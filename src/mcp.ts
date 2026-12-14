/**
 * MCP server, built on the official TypeScript SDK v2
 * (https://github.com/modelcontextprotocol/typescript-sdk).
 *
 * `createMcpHandler` serves the stateless Streamable HTTP transport: the
 * factory below builds a fresh `McpServer` for every request, so nothing is
 * shared between callers and no session storage is needed.
 */
import { type CallToolResult, createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { CALENDAR_IDS, ComputeError, compute, normalize } from './core';
import type { AppEnv } from './env';
import { errorExcerpt } from './http/render';
import { logEvent } from './observability';
import { type Principal, SCOPES, type Scope, authenticate } from './schedule/auth';
import { MAX_IDEMPOTENCY_KEY_LENGTH, cancelSchedule, createSchedule, getSchedule } from './schedule/service';
import { ScheduleError } from './schedule/target';

const EXPRESSION_GUIDE = `Expression grammar (whitespace is ignored):
  point  := anchor, then any number of offsets, with an optional @zone
  anchor := now | today | tomorrow | yesterday
          | next-<weekday> | last-<weekday> | this-<weekday>
          | YYYY-MM-DD | YYYY-MM-DDTHH:MM[:SS][Z|+HH:MM]
  offset := (+|-)<integer><unit>, unit = y | mo | w | d | bd (business days) | h | m (minutes) | s
  zone   := @<IANA name>, e.g. @America/Phoenix
  range  := point..point  (the duration from the first to the second)
Examples:
  today+90d                           90 days from today
  2027-03-01-45bd                     45 business days before a date
  2026-01-31+1mo                      month arithmetic clamps to month end (2026-02-28)
  today..2027-06-30                   days, business days, and ISO duration until a date
  next-friday@America/Phoenix         a weekday relative to today in a zone
  2026-12-11T09:00@America/Phoenix    a wall-clock time in a zone
Offsets apply left to right. A bare date has no time of day; h/m/s offsets start from its midnight.`;

const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] });
const failure = (message: string): CallToolResult => ({ ...text(message), isError: true });

function structured(value: object): CallToolResult {
  return { ...text(JSON.stringify(value, null, 2)), structuredContent: { ...value } };
}

const INTERNAL_ERROR = 'Internal error. Please try again later.';

/**
 * Turns expected failures into tool errors the model can read and correct.
 * Anything else is logged and reported generically, so internal details
 * (binding names, stack traces) never reach the caller.
 */
async function guarded(env: AppEnv, tool: string, run: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScheduleError || error instanceof ComputeError) return failure(error.message);
    logEvent(env, 'mcp_tool_error', { tool, detail: error instanceof Error ? error.stack ?? error.message : String(error) }, 'error');
    return failure(INTERNAL_ERROR);
  }
}

/** Builds the server for one request. Scheduling tools exist only for a key with the matching scope. */
function buildServer(env: AppEnv, principal: Principal | undefined): McpServer {
  const server = new McpServer({ name: 'compute.date', version: '1.0.0' });

  server.registerTool(
    'compute_date',
    {
      title: 'Compute a date, time, or duration',
      description:
        'Exact date arithmetic: add or subtract calendar units and business days, find weekdays, ' +
        'measure the time between two dates, and convert between time zones. Use this instead of ' +
        `mental arithmetic whenever a date or duration must be correct.\n\n${EXPRESSION_GUIDE}`,
      inputSchema: z.object({
        expression: z.string().min(1).max(200).describe('A compute.date expression, e.g. "today+90d" or "today..2027-06-30"'),
        timezone: z
          .string()
          .optional()
          .describe('IANA zone used for "today"/"now" and for times without an @zone. Defaults to UTC.'),
        calendar: z
          .enum(CALENDAR_IDS as [string, ...string[]])
          .optional()
          .describe('Holiday calendar for business days: "none" (weekends only, the default) or "us" (US federal).'),
        output_timezone: z.string().optional().describe('IANA zone to display a date-time result in.'),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ expression, timezone, calendar, output_timezone }) =>
      guarded(env, 'compute_date', () => {
        try {
          return structured(compute(expression, { zone: timezone, calendar, outputZone: output_timezone }));
        } catch (error) {
          if (!(error instanceof ComputeError)) throw error;
          return failure(`${error.message}\n\n${errorExcerpt(normalize(expression), error)}`);
        }
      }),
  );

  if (!principal) return server;
  const can = (scope: Scope): boolean => principal.scopes.has(scope);

  if (can('schedule:write')) server.registerTool(
    'schedule_webhook',
    {
      title: 'Schedule a webhook',
      description:
        'Schedules an HTTPS POST to a URL at a future moment (at most 366 days ahead). The request body is ' +
        'JSON: { id, scheduledFor, attempt, payload }. Deliveries are signed, retried up to 5 times, and ' +
        'at-least-once. Returns the schedule id needed to check or cancel it. Pass idempotency_key to make ' +
        'retrying this call safe: a repeat with the same key returns the original schedule.',
      inputSchema: z.object({
        at: z.string().min(1).max(200).describe('When to fire, as a compute.date expression naming one moment, e.g. "tomorrow+9h@America/Phoenix"'),
        url: z.string().describe('Public https:// URL to POST to'),
        payload: z.unknown().optional().describe('Any JSON value to include in the delivery (64 KB max)'),
        timezone: z.string().optional().describe('IANA zone for "at" when it has no @zone. Defaults to UTC.'),
        idempotency_key: z
          .string()
          .min(1)
          .max(MAX_IDEMPOTENCY_KEY_LENGTH)
          .optional()
          .describe('Optional client-chosen key; repeating a call with the same key returns the original schedule'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ at, url, payload, timezone, idempotency_key }) =>
      guarded(env, 'schedule_webhook', async () => {
        const { schedule } = await createSchedule(env, principal, { at, url, payload, zone: timezone, idempotencyKey: idempotency_key });
        return structured(schedule);
      }),
  );

  if (can('schedule:read')) server.registerTool(
    'get_schedule',
    {
      title: 'Get a scheduled webhook',
      description: 'Returns the status, fire time, and delivery attempts of a scheduled webhook.',
      inputSchema: z.object({ id: z.string().describe('The id returned by schedule_webhook') }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => guarded(env, 'get_schedule', async () => structured(await getSchedule(env, principal, id))),
  );

  if (can('schedule:write')) server.registerTool(
    'cancel_schedule',
    {
      title: 'Cancel a scheduled webhook',
      description: 'Cancels a pending scheduled webhook. A webhook that already fired is returned unchanged.',
      inputSchema: z.object({ id: z.string().describe('The id returned by schedule_webhook') }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => guarded(env, 'cancel_schedule', async () => structured(await cancelSchedule(env, principal, id))),
  );

  return server;
}

const CORS_ALLOW_HEADERS = 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id';
const CORS_EXPOSE_HEADERS = 'mcp-session-id, mcp-protocol-version';

function allowedOrigins(env: AppEnv): string[] | undefined {
  const list = env.MCP_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean);
  return list?.length ? list : undefined;
}

function withCors(response: Response, origin: string): Response {
  const result = new Response(response.body, response);
  result.headers.set('access-control-allow-origin', origin);
  result.headers.set('access-control-expose-headers', CORS_EXPOSE_HEADERS);
  if (origin !== '*') result.headers.append('vary', 'Origin');
  return result;
}

const jsonError = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  Response.json({ error: { message } }, { status, headers: { 'cache-control': 'no-store', ...headers } });

/**
 * Serves `/mcp`. `compute_date` is open to everyone; the scheduling tools are
 * listed only when the connection carries an API key with the matching scope.
 *
 * Browser clients are allowed through CORS. A bearer token is not attached by
 * a browser on its own (unlike a cookie), so cross-origin calls cannot borrow
 * a user's access; MCP_ALLOWED_ORIGINS narrows this to named origins anyway.
 */
export function createMcpEndpoint(env: AppEnv): (request: Request) => Promise<Response> {
  const handler = createMcpHandler(
    (context) => {
      const auth = context.authInfo;
      const principal: Principal | undefined = auth
        ? {
            keyId: auth.clientId,
            tenant: String(auth.extra?.tenant ?? auth.clientId),
            scopes: new Set(auth.scopes.filter((scope): scope is Scope => SCOPES.includes(scope as Scope))),
          }
        : undefined;
      return buildServer(env, principal);
    },
    // Every tool answers in one shot, so a single JSON body beats an SSE stream.
    { responseMode: 'json' },
  );

  return async (request) => {
    const origin = request.headers.get('origin');
    const allowList = allowedOrigins(env);
    if (origin && allowList && !allowList.includes(origin)) return jsonError(403, 'origin not allowed');
    const corsOrigin = origin && allowList ? origin : '*';

    if (request.method === 'OPTIONS') {
      return withCors(
        new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS,
            'access-control-max-age': '86400',
          },
        }),
        corsOrigin,
      );
    }

    const authentication = await authenticate(request, env);
    if (authentication.status === 'denied' && request.headers.has('authorization')) {
      // A wrong key is an error, not a silent downgrade to the public tools.
      logEvent(env, 'auth_denied', { surface: 'mcp', ip: request.headers.get('cf-connecting-ip') });
      return withCors(jsonError(401, 'invalid bearer token', { 'www-authenticate': 'Bearer realm="compute.date"' }), corsOrigin);
    }
    const principal = authentication.status === 'authenticated' ? authentication.principal : undefined;

    const limiter = principal ? env.RATE_LIMIT_SCHEDULER : env.RATE_LIMIT_PUBLIC;
    const limitKey = principal ? principal.keyId : (request.headers.get('cf-connecting-ip') ?? 'unknown');
    if (limiter && !(await limiter.limit({ key: limitKey })).success) {
      logEvent(env, 'rate_limited', { surface: 'mcp', keyId: principal?.keyId });
      return withCors(jsonError(429, 'too many requests; slow down', { 'retry-after': '60' }), corsOrigin);
    }

    const response = await handler.fetch(
      request,
      // Tools need only the key id and scopes, so the secret itself is not passed along.
      principal
        ? { authInfo: { token: '', clientId: principal.keyId, scopes: [...principal.scopes], extra: { tenant: principal.tenant } } }
        : undefined,
    );
    return withCors(response, corsOrigin);
  };
}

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
import { authorize } from './schedule/auth';
import { cancelSchedule, createSchedule, getSchedule } from './schedule/service';
import { ScheduleError } from './schedule/target';

const SCHEDULE_SCOPE = 'schedule';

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

/** Turns expected failures into tool errors the model can read and correct. */
async function guarded(run: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScheduleError || error instanceof ComputeError) return failure(error.message);
    throw error;
  }
}

function buildServer(env: AppEnv, canSchedule: boolean): McpServer {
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
    ({ expression, timezone, calendar, output_timezone }) => {
      try {
        return structured(compute(expression, { zone: timezone, calendar, outputZone: output_timezone }));
      } catch (error) {
        if (!(error instanceof ComputeError)) throw error;
        return failure(`${error.message}\n\n${errorExcerpt(normalize(expression), error)}`);
      }
    },
  );

  const requireScheduling = (): CallToolResult | undefined =>
    canSchedule ? undefined : failure('Scheduling requires an "Authorization: Bearer <token>" header on the MCP connection.');

  server.registerTool(
    'schedule_webhook',
    {
      title: 'Schedule a webhook',
      description:
        'Schedules an HTTPS POST to a URL at a future moment (at most 366 days ahead). The request body is ' +
        'JSON: { id, scheduledFor, attempt, payload }. Deliveries are signed, retried up to 5 times, and ' +
        'at-least-once. Returns the schedule id needed to check or cancel it.',
      inputSchema: z.object({
        at: z.string().min(1).max(200).describe('When to fire, as a compute.date expression naming one moment, e.g. "tomorrow+9h@America/Phoenix"'),
        url: z.string().describe('Public https:// URL to POST to'),
        payload: z.unknown().optional().describe('Any JSON value to include in the delivery (64 KB max)'),
        timezone: z.string().optional().describe('IANA zone for "at" when it has no @zone. Defaults to UTC.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ at, url, payload, timezone }) =>
      guarded(async () => requireScheduling() ?? structured(await createSchedule(env, { at, url, payload, zone: timezone }))),
  );

  server.registerTool(
    'get_schedule',
    {
      title: 'Get a scheduled webhook',
      description: 'Returns the status, fire time, and delivery attempts of a scheduled webhook.',
      inputSchema: z.object({ id: z.string().describe('The id returned by schedule_webhook') }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => guarded(async () => requireScheduling() ?? structured(await getSchedule(env, id))),
  );

  server.registerTool(
    'cancel_schedule',
    {
      title: 'Cancel a scheduled webhook',
      description: 'Cancels a pending scheduled webhook. A webhook that already fired is returned unchanged.',
      inputSchema: z.object({ id: z.string().describe('The id returned by schedule_webhook') }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ id }) => guarded(async () => requireScheduling() ?? structured(await cancelSchedule(env, id))),
  );

  return server;
}

/**
 * Serves `/mcp`. `compute_date` is open to everyone; the scheduling tools
 * work only when the connection carries the scheduler bearer token.
 *
 * No Origin check is needed here: the open tool is read-only and public, and
 * the privileged tools are gated by a bearer token, which a browser does not
 * attach on its own (unlike a cookie).
 */
export function createMcpEndpoint(env: AppEnv): (request: Request) => Promise<Response> {
  const handler = createMcpHandler(
    (context) => buildServer(env, context.authInfo?.scopes.includes(SCHEDULE_SCOPE) ?? false),
    // Every tool answers in one shot, so a single JSON body beats an SSE stream.
    { responseMode: 'json' },
  );

  return async (request) => {
    const authorized = (await authorize(request, env.SCHEDULER_TOKEN)) === 'authorized';
    return handler.fetch(
      request,
      // Tools only need the scope, so the secret itself is not passed along.
      authorized ? { authInfo: { token: '', clientId: 'owner', scopes: [SCHEDULE_SCOPE] } } : undefined,
    );
  };
}

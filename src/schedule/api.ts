/**
 * REST surface for scheduled webhooks:
 *
 *   POST   /schedules      { at, url, payload?, tz? }  -> 201 schedule (200 on an idempotent replay)
 *   GET    /schedules/:id                              -> 200 schedule
 *   DELETE /schedules/:id                              -> 200 schedule (cancelled)
 *
 * Every route requires `Authorization: Bearer <key>`; POST and DELETE need the
 * `schedule:write` scope and GET needs `schedule:read`. POST accepts an
 * `Idempotency-Key` header.
 */
import { ComputeError } from '../core';
import type { AppEnv } from '../env';
import { logEvent } from '../observability';
import { type Principal, type Scope, authenticate, hasScope } from './auth';
import { cancelSchedule, createSchedule, getSchedule } from './service';
import { ScheduleError } from './target';

const MAX_BODY_BYTES = 128 * 1024;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

const failure = (status: number, message: string, headers?: Record<string, string>): Response =>
  json(status, { error: { message } }, headers);

/** Reads at most `limit` bytes of the body, stopping (and cancelling the stream) as soon as it is exceeded. */
async function readCapped(request: Request, limit: number): Promise<string> {
  const tooLarge = new ScheduleError(413, 'request body is too large');
  // Refuse early when the client declares an oversized body.
  if (Number(request.headers.get('content-length') ?? 0) > limit) throw tooLarge;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw tooLarge;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await readCapped(request, MAX_BODY_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ScheduleError(400, 'request body must be JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ScheduleError(400, 'request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value === '') throw new ScheduleError(400, `"${field}" is required and must be a string`);
  return value;
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ScheduleError(400, `"${field}" must be a string`);
  return value;
}

function requireScope(principal: Principal, scope: Scope): void {
  if (!hasScope(principal, scope)) throw new ScheduleError(403, `this key lacks the ${scope} scope`);
}

async function route(request: Request, env: AppEnv, url: URL, principal: Principal): Promise<Response> {
  const [, , id, extra] = url.pathname.split('/');
  if (extra !== undefined) return failure(404, 'not found');

  if (id === undefined || id === '') {
    if (request.method !== 'POST') return failure(405, 'method not allowed', { allow: 'POST' });
    requireScope(principal, 'schedule:write');
    const body = await readBody(request);
    const { schedule, created } = await createSchedule(env, principal, {
      at: requireString(body, 'at'),
      url: requireString(body, 'url'),
      payload: body.payload,
      zone: optionalString(body, 'tz'),
      idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
    });
    return json(created ? 201 : 200, schedule, { location: `/schedules/${schedule.id}` });
  }

  switch (request.method) {
    case 'GET':
      requireScope(principal, 'schedule:read');
      return json(200, await getSchedule(env, principal, id));
    case 'DELETE':
      requireScope(principal, 'schedule:write');
      return json(200, await cancelSchedule(env, principal, id));
    default:
      return failure(405, 'method not allowed', { allow: 'GET, DELETE' });
  }
}

export async function handleScheduleRequest(request: Request, env: AppEnv, url: URL): Promise<Response> {
  const authentication = await authenticate(request, env);
  if (authentication.status === 'disabled') return failure(503, 'scheduling is not configured on this deployment');
  if (authentication.status === 'denied') {
    logEvent(env, 'auth_denied', { surface: 'rest', ip: request.headers.get('cf-connecting-ip') });
    return failure(401, 'a valid bearer token is required', { 'www-authenticate': 'Bearer realm="compute.date"' });
  }
  const { principal } = authentication;

  if (env.RATE_LIMIT_SCHEDULER && !(await env.RATE_LIMIT_SCHEDULER.limit({ key: principal.keyId })).success) {
    logEvent(env, 'rate_limited', { surface: 'rest', keyId: principal.keyId });
    return failure(429, 'too many requests for this key; slow down', { 'retry-after': '60' });
  }

  try {
    return await route(request, env, url, principal);
  } catch (error) {
    if (error instanceof ScheduleError) return failure(error.status, error.message);
    if (error instanceof ComputeError) return failure(400, `"at": ${error.message}`);
    throw error;
  }
}

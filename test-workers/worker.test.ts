/**
 * Integration tests that run inside the Workers runtime: routing, headers,
 * MCP, and the scheduler end to end (Durable Objects, alarms, quota).
 * Outbound requests (webhook receivers, DNS-over-HTTPS) are mocked with MSW.
 */
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { network } from './network';

const BASE = 'https://compute.date';
const HOOK = 'https://hooks.example.com/in';

const call = (path: string, init: RequestInit = {}): Promise<Response> => exports.default.fetch(new Request(`${BASE}${path}`, init));

const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

async function createSchedule(key: string, body: object, headers: Record<string, string> = {}): Promise<Response> {
  return call('/schedules', {
    method: 'POST',
    headers: { ...bearer(key), 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const stubFor = (id: string) => env.SCHEDULES.get(env.SCHEDULES.idFromString(id));

/** Answers DoH lookups for the webhook host with the given IPv4 address. */
function mockDns(address = '93.184.216.34'): void {
  network.use(
    http.get('https://cloudflare-dns.com/dns-query', ({ request }) => {
      const type = Number(new URL(request.url).searchParams.get('type'));
      return HttpResponse.json({ Status: 0, Answer: type === 1 ? [{ type: 1, data: address }] : [] });
    }),
  );
}

/** Sends one MCP JSON-RPC request and returns the result, accepting either a JSON or an SSE response. */
async function mcp(method: string, params: object = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await call('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  if (!response.ok) return { status: response.status, body: text };
  const data = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('')
    : text;
  return { status: response.status, body: JSON.parse(data) };
}

const toolNames = async (headers: Record<string, string> = {}): Promise<string[]> =>
  ((await mcp('tools/list', {}, headers)).body.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();

describe('URL API', () => {
  it('computes an expression as text', async () => {
    const response = await call('/2026-01-31+1mo');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('2026-02-28');
  });

  it('adds security headers everywhere and a strict CSP on HTML', async () => {
    const html = await call('/', { headers: { accept: 'text/html' } });
    expect(html.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(html.headers.get('x-frame-options')).toBe('DENY');
    for (const response of [html, await call('/today'), await call('/schedules')]) {
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    }
    const text = await call('/today');
    expect(text.headers.get('content-security-policy')).toBeNull();
  });

  it('answers HEAD without a body', async () => {
    const response = await call('/today+1d', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('robots.txt allows only the home page', async () => {
    expect(await (await call('/robots.txt')).text()).toBe('User-agent: *\nAllow: /$\nDisallow: /\n');
  });

  it('a business-day expression at the limit stays fast in the runtime', async () => {
    const started = Date.now();
    const response = await call(`/2026-01-01${'+99999bd-99999bd'.repeat(11)}?cal=us`);
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('MCP', () => {
  it('lists only compute_date without a key', async () => {
    expect(await toolNames()).toEqual(['compute_date']);
  });

  it('lists only the tools a key is scoped for', async () => {
    expect(await toolNames(bearer('reader-key'))).toEqual(['compute_date', 'get_schedule']);
    expect(await toolNames(bearer('writer-key'))).toEqual(['cancel_schedule', 'compute_date', 'get_schedule', 'schedule_webhook']);
    expect(await toolNames(bearer('legacy-token'))).toEqual(['cancel_schedule', 'compute_date', 'get_schedule', 'schedule_webhook']);
  });

  it('refuses a wrong key instead of silently downgrading', async () => {
    const { status } = await mcp('tools/list', {}, bearer('nope'));
    expect(status).toBe(401);
  });

  it('computes through the compute_date tool', async () => {
    const { body } = await mcp('tools/call', { name: 'compute_date', arguments: { expression: '2026-01-31+1mo' } });
    expect(body.result.structuredContent.value).toBe('2026-02-28');
  });

  it('answers CORS preflight with the MCP headers allowed', async () => {
    const response = await call('/mcp', { method: 'OPTIONS', headers: { origin: 'https://app.example.com' } });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toContain('mcp-protocol-version');
  });

  it('schedules with an idempotency key through the tool', async () => {
    mockDns();
    const args = { at: 'tomorrow', url: HOOK, payload: { via: 'mcp' }, idempotency_key: 'mcp-1' };
    const first = await mcp('tools/call', { name: 'schedule_webhook', arguments: args }, bearer('other-key'));
    const second = await mcp('tools/call', { name: 'schedule_webhook', arguments: args }, bearer('other-key'));
    expect(first.body.result.isError).toBeFalsy();
    expect(second.body.result.structuredContent.id).toBe(first.body.result.structuredContent.id);
    await call(`/schedules/${first.body.result.structuredContent.id}`, { method: 'DELETE', headers: bearer('other-key') });
  });
});

describe('scheduler', () => {
  it('delivers a signed webhook when the alarm fires', async () => {
    mockDns();
    // Read everything inside the handler: request bodies cannot cross Durable Object contexts.
    let delivered: { signature: string; body: string } | undefined;
    network.use(
      http.post(HOOK, async ({ request }) => {
        delivered = { signature: request.headers.get('x-compute-date-signature') ?? '', body: await request.text() };
        return new HttpResponse(null, { status: 204 });
      }),
    );

    const created = await createSchedule('writer-key', { at: 'tomorrow', url: HOOK, payload: { order: 7 } });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    expect(await runDurableObjectAlarm(stubFor(id))).toBe(true);
    expect(delivered).toBeDefined();
    const signature = delivered?.signature ?? '';
    // Rotation: one signature per secret, current first.
    expect(signature.split(',')).toHaveLength(2);
    expect(signature).toMatch(/^v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
    expect(JSON.parse(delivered?.body ?? '{}').payload).toEqual({ order: 7 });

    const status = await (await call(`/schedules/${id}`, { headers: bearer('writer-key') })).json();
    expect(status).toMatchObject({ status: 'delivered', attempts: 1, lastResult: 'HTTP 204' });
  });

  it('fails permanently, without posting, when the host resolves to a private address', async () => {
    mockDns('10.0.0.5');
    let posted = false;
    network.use(
      http.post(HOOK, () => {
        posted = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { id } = (await (await createSchedule('writer-key', { at: 'tomorrow', url: HOOK })).json()) as { id: string };
    await runDurableObjectAlarm(stubFor(id));
    expect(posted).toBe(false);
    const status = (await (await call(`/schedules/${id}`, { headers: bearer('writer-key') })).json()) as { status: string; lastResult: string };
    expect(status.status).toBe('failed');
    expect(status.lastResult).toContain('non-public');
  });

  it('retries a 503 later, honoring a longer Retry-After', async () => {
    mockDns();
    network.use(http.post(HOOK, () => new HttpResponse(null, { status: 503, headers: { 'retry-after': '900' } })));
    const { id } = (await (await createSchedule('writer-key', { at: 'tomorrow', url: HOOK })).json()) as { id: string };
    const stub = stubFor(id);
    const before = Date.now();
    await runDurableObjectAlarm(stub);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    // The base delay is 30 s (±20%); the receiver asked for 900 s.
    expect((alarm ?? 0) - before).toBeGreaterThanOrEqual(899_000);
    await call(`/schedules/${id}`, { method: 'DELETE', headers: bearer('writer-key') });
  });

  it('cancels a pending schedule and does not deliver it', async () => {
    const { id } = (await (await createSchedule('writer-key', { at: 'tomorrow', url: HOOK })).json()) as { id: string };
    const cancelled = await call(`/schedules/${id}`, { method: 'DELETE', headers: bearer('writer-key') });
    expect(((await cancelled.json()) as { status: string }).status).toBe('cancelled');
    // The retention alarm erases the record rather than delivering.
    await runDurableObjectAlarm(stubFor(id));
    expect((await call(`/schedules/${id}`, { headers: bearer('writer-key') })).status).toBe(404);
  });

  it('keys of one tenant share schedules; other tenants cannot see them', async () => {
    const { id } = (await (await createSchedule('writer-key', { at: 'tomorrow', url: HOOK })).json()) as { id: string };
    expect((await call(`/schedules/${id}`, { headers: bearer('reader-key') })).status).toBe(200);
    expect((await call(`/schedules/${id}`, { headers: bearer('rotated-key') })).status).toBe(200);
    expect((await call(`/schedules/${id}`, { headers: bearer('other-key') })).status).toBe(404);
    expect((await call(`/schedules/${id}`, { method: 'DELETE', headers: bearer('other-key') })).status).toBe(404);
    expect((await call(`/schedules/${id}`, { method: 'DELETE', headers: bearer('reader-key') })).status).toBe(403);
    expect((await call(`/schedules/${id}`, { method: 'DELETE', headers: bearer('writer-key') })).status).toBe(200);
  });

  it('an Idempotency-Key replays the original, and conflicts on a different request', async () => {
    const headers = { 'idempotency-key': 'order-42' };
    const first = await createSchedule('other-key', { at: 'tomorrow', url: HOOK, payload: { n: 1 } }, headers);
    const replay = await createSchedule('other-key', { at: 'tomorrow+1h', url: HOOK, payload: { n: 1 } }, headers);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    const firstBody = (await first.json()) as { id: string };
    expect(((await replay.json()) as { id: string }).id).toBe(firstBody.id);
    const conflict = await createSchedule('other-key', { at: 'tomorrow', url: HOOK, payload: { n: 2 } }, headers);
    expect(conflict.status).toBe(409);
    // The same key under another tenant is independent.
    expect((await createSchedule('writer-key', { at: 'tomorrow', url: HOOK, payload: { n: 2 } }, headers)).status).toBe(201);
    await call(`/schedules/${firstBody.id}`, { method: 'DELETE', headers: bearer('other-key') });
  });

  it('caps pending schedules per tenant and frees a slot on cancel', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await createSchedule('quota-key', { at: 'tomorrow', url: HOOK });
      expect(response.status).toBe(201);
      ids.push(((await response.json()) as { id: string }).id);
    }
    expect((await createSchedule('quota-key', { at: 'tomorrow', url: HOOK })).status).toBe(429);
    await call(`/schedules/${ids[0]}`, { method: 'DELETE', headers: bearer('quota-key') });
    expect((await createSchedule('quota-key', { at: 'tomorrow', url: HOOK })).status).toBe(201);
  });

  it('the watchdog hook re-arms a pending schedule that lost its alarm', async () => {
    const { id } = (await (await createSchedule('writer-key', { at: 'tomorrow', url: HOOK })).json()) as { id: string };
    const stub = stubFor(id);
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    expect(await stub.ensureArmed()).toBe(true);
    expect(await stub.ensureArmed()).toBe(false);
    await call(`/schedules/${id}`, { method: 'DELETE', headers: bearer('writer-key') });
  });

  it('rejects requests without a valid key', async () => {
    expect((await call('/schedules/x')).status).toBe(401);
    expect((await call('/schedules/x', { headers: bearer('wrong') })).status).toBe(401);
  });
});

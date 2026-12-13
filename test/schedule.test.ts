import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import type { AppEnv } from '../src/env';
import { handleScheduleRequest } from '../src/schedule/api';
import { createHash } from 'node:crypto';
import { authenticate, parseKeys, timingSafeEqual } from '../src/schedule/auth';
import {
  type Job,
  MAX_ATTEMPTS,
  MAX_RETRY_DELAY_SECONDS,
  deliver,
  nextRetryDelay,
  parseRetryAfter,
  retryDelaySeconds,
  sign,
  signatureHeader,
} from '../src/schedule/delivery';
import { checkPublicHost, isPrivateIPv4, isPrivateIPv6 } from '../src/schedule/resolve';
import { ScheduleError, validateTarget } from '../src/schedule/target';

const JOB: Job = {
  id: 'abc123',
  url: 'https://hooks.example.com/in',
  payload: { order: 42 },
  fireAt: Date.UTC(2027, 0, 1) / 1000,
  createdAt: Date.UTC(2026, 11, 12) / 1000,
  status: 'scheduled',
  attempts: 0,
  lastResult: null,
  completedAt: null,
};

describe('webhook targets', () => {
  test('public https URLs are accepted and normalized', () => {
    assert.equal(validateTarget('https://hooks.example.com/in?x=1#frag'), 'https://hooks.example.com/in?x=1');
    assert.equal(validateTarget('https://Hooks.Example.COM./in'), 'https://hooks.example.com/in');
  });

  for (const [url, reason] of [
    ['not a url', 'absolute'],
    ['http://hooks.example.com/', 'https'],
    ['https://user:pw@hooks.example.com/', 'credentials'],
    ['https://hooks.example.com:8443/', 'port'],
    ['https://127.0.0.1/', 'IP address'],
    ['https://2130706433/', 'IP address'],
    ['https://0x7f.1/', 'IP address'],
    ['https://[::1]/', 'IP address'],
    ['https://localhost/', 'public host'],
    ['https://intranet/', 'public host'],
    ['https://db.internal/', 'public host'],
    ['https://printer.local/', 'public host'],
    ['https://localhost./', 'public host'],
    ['https://foo.localhost./', 'public host'],
    ['https://printer.local./', 'public host'],
    ['https://metadata.google.internal./', 'public host'],
    ['https://nas.corp/', 'public host'],
    ['https://router.home/', 'public host'],
    ['https://1.0.0.127.in-addr.arpa/', 'public host'],
    ['https://box.localdomain/', 'public host'],
    ['https://svc.private/', 'public host'],
    ['https://hidden.onion/', 'public host'],
  ] as const) {
    test(`rejects ${url}`, () => {
      assert.throws(
        () => validateTarget(url),
        (error) => error instanceof ScheduleError && error.status === 400 && error.message.includes(reason),
      );
    });
  }
});

describe('delivery', () => {
  const deps = (fetchImpl: typeof fetch) => ({ fetch: fetchImpl, signingSecrets: ['secret'], now: 1_800_000_000 });

  test('signature is HMAC-SHA256 over "<timestamp>.<body>"', async () => {
    const expected = createHmac('sha256', 'secret').update('1800000000.{"a":1}').digest('hex');
    assert.equal(await sign('secret', 1_800_000_000, '{"a":1}'), `v1=${expected}`);
  });

  test('posts a signed JSON envelope and reports success', async () => {
    let captured: Request | undefined;
    const outcome = await deliver(
      JOB,
      1,
      deps(async (input, init) => {
        captured = new Request(input, init);
        return new Response('ok');
      }),
    );
    assert.deepEqual(outcome, { type: 'delivered', detail: 'HTTP 200' });
    assert.ok(captured);
    assert.equal(captured.method, 'POST');
    assert.equal(captured.redirect, 'manual');
    assert.equal(captured.headers.get('x-compute-date-id'), 'abc123');

    const body = await captured.text();
    assert.deepEqual(JSON.parse(body), {
      id: 'abc123',
      scheduledFor: '2027-01-01T00:00:00.000Z',
      attempt: 1,
      payload: { order: 42 },
    });
    assert.equal(captured.headers.get('x-compute-date-signature'), await sign('secret', 1_800_000_000, body));
  });

  test('server errors and network failures are retried; client errors and redirects are not', async () => {
    const status = (code: number) => deliver(JOB, 1, deps(async () => new Response(null, { status: code })));
    assert.equal((await status(503)).type, 'retry');
    assert.equal((await status(429)).type, 'retry');
    assert.equal((await status(404)).type, 'failed');
    assert.equal((await status(302)).type, 'failed');

    const offline = await deliver(
      JOB,
      1,
      deps(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    assert.deepEqual(offline, { type: 'retry', detail: 'TypeError: fetch failed' });
  });

  test('retry delays grow and stop after the last attempt', () => {
    const delays = Array.from({ length: MAX_ATTEMPTS }, (_, index) => retryDelaySeconds(index + 1));
    assert.deepEqual(delays, [30, 120, 600, 3600, undefined]);
  });

  test('retry delays are jittered by up to 20% either way', () => {
    assert.equal(nextRetryDelay(100, undefined, 0), 80);
    assert.equal(nextRetryDelay(100, undefined, 0.5), 100);
    assert.equal(nextRetryDelay(100, undefined, 0.999999), 120);
  });

  test('a longer Retry-After is honored, capped at an hour', () => {
    assert.equal(nextRetryDelay(30, 300, 0.5), 300);
    assert.equal(nextRetryDelay(600, 10, 0.5), 600);
    assert.equal(nextRetryDelay(3600, 86_400, 0.999), MAX_RETRY_DELAY_SECONDS);
  });

  test('Retry-After is read as seconds or as an HTTP date', async () => {
    assert.equal(parseRetryAfter('120', 1_800_000_000), 120);
    assert.equal(parseRetryAfter(new Date(1_800_000_090_000).toUTCString(), 1_800_000_000), 90);
    assert.equal(parseRetryAfter('soon', 1_800_000_000), undefined);
    assert.equal(parseRetryAfter(null, 1_800_000_000), undefined);
    const outcome = await deliver(JOB, 1, deps(async () => new Response(null, { status: 429, headers: { 'retry-after': '45' } })));
    assert.deepEqual(outcome, { type: 'retry', detail: 'HTTP 429', retryAfterSeconds: 45 });
  });

  test('while rotating, both secrets sign and either verifies', async () => {
    const header = await signatureHeader(['new', 'old'], 1_800_000_000, '{}');
    assert.equal(header, `${await sign('new', 1_800_000_000, '{}')},${await sign('old', 1_800_000_000, '{}')}`);
  });

  test('a failed host check stops delivery before any request', async () => {
    let called = false;
    const fetchSpy = async () => {
      called = true;
      return new Response('ok');
    };
    const blocked = await deliver(JOB, 1, {
      ...deps(fetchSpy),
      checkHost: async () => ({ ok: false, permanent: true, reason: 'private' }),
    });
    assert.deepEqual(blocked, { type: 'failed', detail: 'private' });
    const flaky = await deliver(JOB, 1, {
      ...deps(fetchSpy),
      checkHost: async () => ({ ok: false, permanent: false, reason: 'dns down' }),
    });
    assert.deepEqual(flaky, { type: 'retry', detail: 'dns down' });
    assert.equal(called, false);
  });
});

describe('delivery-time DNS check', () => {
  test('private and special IPv4 ranges are refused', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', 'bogus']) {
      assert.equal(isPrivateIPv4(address), true, address);
    }
    for (const address of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '100.128.0.1']) assert.equal(isPrivateIPv4(address), false, address);
  });

  test('private and special IPv6 ranges are refused, including embedded IPv4', () => {
    for (const address of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::10.0.0.1', '2001:db8::1', 'zz::1']) {
      assert.equal(isPrivateIPv6(address), true, address);
    }
    for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:1.1.1.1']) assert.equal(isPrivateIPv6(address), false, address);
  });

  const doh = (answers: Record<number, Array<{ type: number; data: string }>>, status = 0): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const type = Number(new URL(String(input)).searchParams.get('type'));
      return Response.json({ Status: status, Answer: answers[type] ?? [] });
    }) as typeof fetch;

  test('a host with only public addresses passes', async () => {
    const result = await checkPublicHost('hooks.example.com', doh({ 1: [{ type: 1, data: '93.184.216.34' }], 28: [] }));
    assert.deepEqual(result, { ok: true });
  });

  test('a host resolving to a private address fails permanently', async () => {
    const result = await checkPublicHost(
      'rebind.example.com',
      doh({ 1: [{ type: 1, data: '93.184.216.34' }], 28: [{ type: 28, data: '::1' }] }),
    );
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.permanent, true);
  });

  test('CNAME records in the answer are ignored; only addresses are judged', async () => {
    const result = await checkPublicHost(
      'alias.example.com',
      doh({ 1: [{ type: 5, data: 'localhost.' }, { type: 1, data: '1.1.1.1' }] }),
    );
    assert.deepEqual(result, { ok: true });
  });

  test('DNS failures and empty answers are retried, not failed', async () => {
    const servfail = await checkPublicHost('hooks.example.com', doh({}, 2));
    assert.equal(!servfail.ok && servfail.permanent, false);
    const empty = await checkPublicHost('hooks.example.com', doh({}));
    assert.equal(!empty.ok && empty.permanent, false);
    const offline = await checkPublicHost('hooks.example.com', (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    assert.equal(!offline.ok && offline.permanent, false);
  });
});

describe('authentication', () => {
  const request = (header?: string): Request =>
    new Request('https://compute.date/schedules', header ? { headers: { authorization: header } } : {});
  const sha = (key: string) => createHash('sha256').update(key).digest('hex');

  test('constant-time comparison is still a correct comparison', async () => {
    assert.equal(await timingSafeEqual('token', 'token'), true);
    assert.equal(await timingSafeEqual('token', 'tokem'), false);
    assert.equal(await timingSafeEqual('token', 'token-longer'), false);
  });

  test('fails closed when no key is configured', async () => {
    assert.deepEqual(await authenticate(request('Bearer anything'), {}), { status: 'disabled' });
    assert.deepEqual(await authenticate(request('Bearer '), { SCHEDULER_TOKEN: '' }), { status: 'disabled' });
    assert.deepEqual(await authenticate(request('Bearer x'), { SCHEDULER_KEYS: 'not json' }), { status: 'disabled' });
  });

  test('SCHEDULER_TOKEN is a full-scope key named "default"', async () => {
    const env = { SCHEDULER_TOKEN: 's3cret' };
    for (const header of ['Bearer s3cret', 'bearer s3cret']) {
      const result = await authenticate(request(header), env);
      assert.equal(result.status, 'authenticated');
      if (result.status === 'authenticated') {
        assert.equal(result.principal.keyId, 'default');
        assert.deepEqual([...result.principal.scopes].sort(), ['schedule:read', 'schedule:write']);
      }
    }
    for (const header of ['Bearer wrong', 'Basic s3cret', undefined]) {
      assert.deepEqual(await authenticate(request(header), env), { status: 'denied' });
    }
  });

  test('SCHEDULER_KEYS holds hashed keys with their own scopes', async () => {
    const env = {
      SCHEDULER_KEYS: JSON.stringify([
        { id: 'reader', sha256: sha('read-key'), scopes: ['schedule:read'] },
        { id: 'writer', sha256: sha('write-key').toUpperCase(), scopes: ['schedule:read', 'schedule:write'] },
      ]),
    };
    const reader = await authenticate(request('Bearer read-key'), env);
    assert.equal(reader.status === 'authenticated' && reader.principal.keyId, 'reader');
    assert.deepEqual(reader.status === 'authenticated' && [...reader.principal.scopes], ['schedule:read']);
    const writer = await authenticate(request('Bearer write-key'), env);
    assert.equal(writer.status === 'authenticated' && writer.principal.keyId, 'writer');
    // The hash itself is not a key.
    assert.deepEqual(await authenticate(request(`Bearer ${sha('read-key')}`), env), { status: 'denied' });
  });

  test('invalid key entries are skipped, never trusted', () => {
    const keys = parseKeys(
      JSON.stringify([
        { id: 'ok', sha256: sha('a'), scopes: ['schedule:read'] },
        { id: 'bad scope', sha256: sha('b'), scopes: ['admin'] },
        { id: 'short-hash', sha256: 'abc', scopes: ['schedule:read'] },
        { id: 'no-scopes', sha256: sha('c'), scopes: [] },
        null,
      ]),
    );
    assert.deepEqual(
      keys.map((key) => key.id),
      ['ok'],
    );
  });
});

describe('REST body limits', () => {
  // The body is rejected before any binding is touched, so no Durable Object namespace is needed.
  const env = { SCHEDULER_TOKEN: 't', SIGNING_SECRET: 's' } as unknown as AppEnv;
  const post = (body: string): Promise<Response> => {
    const request = new Request('https://compute.date/schedules', {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body,
    });
    return handleScheduleRequest(request, env, new URL(request.url));
  };

  test('the limit counts bytes, not characters', async () => {
    // 50k three-byte characters: under the limit in UTF-16 units, over it in bytes.
    const response = await post(JSON.stringify({ at: 'tomorrow', url: 'https://hooks.example.com/', pad: '€'.repeat(50_000) }));
    assert.equal(response.status, 413);
  });

  test('a small malformed body is a 400, not a 413', async () => {
    assert.equal((await post('{')).status, 400);
  });

  test('an oversized streamed body is refused without a Content-Length', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 100) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const request = new Request('https://compute.date/schedules', {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const response = await handleScheduleRequest(request, env, new URL(request.url));
    assert.equal(response.status, 413);
    assert.ok(sent < 10, `read ${sent} chunks before stopping`);
  });

  test('a read-only key cannot create schedules', async () => {
    const readOnly = {
      SCHEDULER_KEYS: JSON.stringify([{ id: 'r', sha256: createHash('sha256').update('r').digest('hex'), scopes: ['schedule:read'] }]),
      SIGNING_SECRET: 's',
    } as unknown as AppEnv;
    const request = new Request('https://compute.date/schedules', { method: 'POST', headers: { authorization: 'Bearer r' }, body: '{}' });
    const response = await handleScheduleRequest(request, readOnly, new URL(request.url));
    assert.equal(response.status, 403);
  });

  test('a bad idempotency key is a 400 before any binding is used', async () => {
    const request = new Request('https://compute.date/schedules', {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'idempotency-key': 'x'.repeat(201) },
      body: JSON.stringify({ at: 'tomorrow', url: 'https://hooks.example.com/' }),
    });
    const response = await handleScheduleRequest(request, env, new URL(request.url));
    assert.equal(response.status, 400);
  });

  test('the per-key rate limit answers 429', async () => {
    const limited = { ...env, RATE_LIMIT_SCHEDULER: { limit: async () => ({ success: false }) } } as unknown as AppEnv;
    const request = new Request('https://compute.date/schedules/x', { headers: { authorization: 'Bearer t' } });
    const response = await handleScheduleRequest(request, limited, new URL(request.url));
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '60');
  });
});

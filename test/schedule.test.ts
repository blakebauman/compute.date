import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import type { AppEnv } from '../src/env';
import { handleScheduleRequest } from '../src/schedule/api';
import { authorize, timingSafeEqual } from '../src/schedule/auth';
import { type Job, MAX_ATTEMPTS, deliver, retryDelaySeconds, sign } from '../src/schedule/delivery';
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
  const deps = (fetchImpl: typeof fetch) => ({ fetch: fetchImpl, signingSecret: 'secret', now: 1_800_000_000 });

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
});

describe('authorization', () => {
  const request = (header?: string): Request =>
    new Request('https://compute.date/schedules', header ? { headers: { authorization: header } } : {});

  test('constant-time comparison is still a correct comparison', async () => {
    assert.equal(await timingSafeEqual('token', 'token'), true);
    assert.equal(await timingSafeEqual('token', 'tokem'), false);
    assert.equal(await timingSafeEqual('token', 'token-longer'), false);
  });

  test('fails closed when no token is configured', async () => {
    assert.equal(await authorize(request('Bearer anything'), undefined), 'disabled');
    assert.equal(await authorize(request('Bearer '), ''), 'disabled');
  });

  test('requires the exact bearer token', async () => {
    assert.equal(await authorize(request('Bearer s3cret'), 's3cret'), 'authorized');
    assert.equal(await authorize(request('bearer s3cret'), 's3cret'), 'authorized');
    assert.equal(await authorize(request('Bearer wrong'), 's3cret'), 'denied');
    assert.equal(await authorize(request('Basic s3cret'), 's3cret'), 'denied');
    assert.equal(await authorize(request(), 's3cret'), 'denied');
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
});

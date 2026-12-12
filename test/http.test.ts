import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { handleComputeRequest } from '../src/http/handler';

const NOW = Date.UTC(2026, 11, 12, 5, 44, 0) / 1000;

/** Parses a JSON body; the shapes asserted on below are checked field by field. */
const body = async (response: Response): Promise<any> => response.json();

const get = (path: string, headers: Record<string, string> = {}): Response =>
  handleComputeRequest(new Request(`https://compute.date${path}`, { headers }), { now: NOW });

describe('URL API', () => {
  test('plain text is the default, so curl gets one bare value', async () => {
    const response = get('/2026-12-11+90d', { accept: '*/*' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(await response.text(), '2027-03-11\n');
  });

  test('JSON by Accept header or ?format=', async () => {
    const byHeader = get('/2026-12-11+90d', { accept: 'application/json' });
    assert.equal((await body(byHeader)).value, '2027-03-11');
    const byQuery = get('/2026-12-11+90d?format=json', { accept: 'text/html' });
    assert.equal(byQuery.headers.get('content-type'), 'application/json; charset=utf-8');
  });

  test('browsers get HTML', async () => {
    const response = get('/2026-12-11+90d', { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' });
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), /<h1>2027-03-11<\/h1>/);
  });

  test('query options: tz, cal, in', async () => {
    assert.equal(await get('/today?tz=America/Phoenix').text(), '2026-12-11\n');
    assert.equal(await get('/2027-03-01-45bd?cal=us').text(), '2026-12-22\n');
    assert.equal(
      await get('/2026-12-11T09:00@America/Phoenix?in=Europe/Berlin').text(),
      '2026-12-11T17:00:00+01:00\n',
    );
  });

  test('percent-encoded paths decode before parsing', async () => {
    assert.equal(await get('/2026-12-11%2B90d').text(), '2027-03-11\n');
    assert.equal(await get('/today%20+%2090d?tz=America/Phoenix').text(), '2027-03-11\n');
  });

  test('absolute answers are cacheable; clock-dependent ones are not', () => {
    assert.equal(get('/2026-12-11+90d').headers.get('cache-control'), 'public, max-age=86400');
    assert.equal(get('/today+90d').headers.get('cache-control'), 'no-store');
  });

  test('errors are 400 with a caret in text and a position in JSON', async () => {
    const text = get('/today+90x');
    assert.equal(text.status, 400);
    assert.match(await text.text(), /^error: expected an offset.*\n\ntoday\+90x\n {5}\^\n$/);

    const json = await body(get('/today+90x?format=json'));
    assert.equal(json.error.code, 'syntax');
    assert.equal(json.error.position, 5);

    assert.equal(get('/%E0%A4%A').status, 400);
  });

  test('HTML output escapes hostile input', async () => {
    const response = get('/%3Cscript%3Ealert(1)%3C%2Fscript%3E', { accept: 'text/html' });
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /<script>alert/);
  });

  test('home page, usage text, and the search-box redirect', async () => {
    assert.match(await get('/', { accept: 'text/html' }).text(), /<form action="\/"/);
    assert.match(await get('/').text(), /^compute\.date - date math as a URL/);

    const redirect = get('/?q=today+%2B+90d%3Fcal%3Dus');
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/today+90d?cal=us');
    assert.equal(get('/?q=today%3Ftz%3DAmerica%2FPhoenix').headers.get('location'), '/today?tz=America/Phoenix');
  });

  test('the search-box redirect cannot leave the origin', () => {
    assert.equal(get('/?q=%2F%2Fevil.example%2Fx').headers.get('location'), '/evil.example/x');
    assert.equal(get('/?q=%5C%5Cevil.example').headers.get('location'), '/%5C%5Cevil.example');
  });

  test('only safe methods are allowed', () => {
    const post = handleComputeRequest(new Request('https://compute.date/today', { method: 'POST' }));
    assert.equal(post.status, 405);
    const options = handleComputeRequest(new Request('https://compute.date/today', { method: 'OPTIONS' }));
    assert.equal(options.status, 204);
  });
});

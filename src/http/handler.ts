/**
 * The URL API: `GET /<expression>` with content negotiation.
 * Uses only web-standard Request/Response, so it runs (and is tested) off Workers.
 */
import { type Computation, type ComputeOptions, ComputeError, compute, normalize } from '../core';
import { renderErrorPage, renderErrorText, renderHomePage, renderResultPage, renderUsageText } from './render';

type Format = 'text' | 'json' | 'html';

const CONTENT_TYPES: Readonly<Record<Format, string>> = {
  text: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
};

/** `?format=` wins; otherwise JSON or HTML only when the client asks for it by name. */
function negotiate(request: Request, url: URL): Format {
  const explicit = url.searchParams.get('format');
  if (explicit === 'text' || explicit === 'json' || explicit === 'html') return explicit;
  const accept = request.headers.get('accept') ?? '';
  if (accept.includes('application/json')) return 'json';
  if (accept.includes('text/html')) return 'html';
  return 'text';
}

function respond(body: string, format: Format, status: number, cacheControl: string): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': CONTENT_TYPES[format],
      'cache-control': cacheControl,
      'access-control-allow-origin': '*',
      vary: 'Accept',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** Serializes a query string, leaving "/" and ":" readable (both are legal there). */
function readableQuery(params: URLSearchParams): string {
  const text = params.toString().replace(/%2F/gi, '/').replace(/%3A/gi, ':');
  return text === '' ? '' : `?${text}`;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function renderResult(result: Computation, format: Format, url: URL): string {
  switch (format) {
    case 'text':
      return `${result.value}\n`;
    case 'json':
      return json(result);
    case 'html': {
      const query = new URLSearchParams(url.searchParams);
      query.delete('format');
      return renderResultPage(result, readableQuery(query));
    }
  }
}

function renderError(expression: string, error: ComputeError, format: Format): string {
  switch (format) {
    case 'text':
      return renderErrorText(expression, error);
    case 'json':
      return json({ error: { code: error.code, message: error.message, position: error.position ?? null }, expression });
    case 'html':
      return renderErrorPage(expression, error);
  }
}

function decodeExpression(pathname: string): string {
  try {
    return decodeURIComponent(pathname.slice(1));
  } catch {
    throw new ComputeError('syntax', 'the URL path is not valid percent-encoding');
  }
}

/**
 * The home page's search box submits `/?q=<expression>`; send it to the
 * canonical `/<expression>` URL. The target is always a same-origin path.
 */
function redirectFromSearch(input: string): Response {
  const [expression = '', query = ''] = normalize(input).split('?', 2);
  const path = encodeURI(expression.replace(/^\/+/, '')).replace(/[#?]/g, encodeURIComponent);
  return new Response(null, { status: 302, headers: { location: `/${path}${readableQuery(new URLSearchParams(query))}` } });
}

export interface ComputeHandlerOptions {
  /** Clock override for tests, in seconds since the Unix epoch. */
  readonly now?: number;
}

export function handleComputeRequest(request: Request, options: ComputeHandlerOptions = {}): Response {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS' },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed\n', { status: 405, headers: { allow: 'GET, HEAD, OPTIONS' } });
  }

  const format = negotiate(request, url);
  const staticCache = 'public, max-age=3600';

  if (url.pathname === '/') {
    const search = url.searchParams.get('q');
    if (search !== null) return redirectFromSearch(search);
    if (format === 'html') return respond(renderHomePage(), 'html', 200, staticCache);
    return respond(renderUsageText(url.origin), 'text', 200, staticCache);
  }
  // Every expression is its own URL, so crawlers would never finish; only the home page is indexable.
  if (url.pathname === '/robots.txt') return respond('User-agent: *\nAllow: /$\nDisallow: /\n', 'text', 200, staticCache);
  if (url.pathname === '/favicon.ico') return new Response(null, { status: 204, headers: { 'cache-control': staticCache } });

  let expression = url.pathname.slice(1);
  try {
    expression = normalize(decodeExpression(url.pathname));
    const params = url.searchParams;
    const computeOptions: ComputeOptions = {
      now: options.now,
      zone: params.get('tz') ?? undefined,
      calendar: params.get('cal') ?? undefined,
      outputZone: params.get('in') ?? undefined,
    };
    const result = compute(expression, computeOptions);
    // Absolute expressions are pure functions of the URL; relative ones change by the second.
    const cacheControl = result.relativeToNow ? 'no-store' : 'public, max-age=86400';
    return respond(renderResult(result, format, url), format, 200, cacheControl);
  } catch (error) {
    if (!(error instanceof ComputeError)) throw error;
    return respond(renderError(expression, error, format), format, 400, 'no-store');
  }
}

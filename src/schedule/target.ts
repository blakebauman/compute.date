/**
 * Validation of webhook targets. A scheduler that will POST anywhere is a
 * request-forgery tool, so targets must be public HTTPS hosts on port 443.
 */
export class ScheduleError extends Error {
  override readonly name = 'ScheduleError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Special-use and conventionally private name suffixes (RFC 6761, RFC 6762, RFC 8375, RFC 9476, and common LAN names). */
const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.private',
  '.corp',
  '.home',
  '.lan',
  '.arpa',
  '.test',
  '.invalid',
  '.example',
  '.onion',
  '.alt',
];

/** Returns the normalized URL, or throws a 400 `ScheduleError`. */
export function validateTarget(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ScheduleError(400, 'url must be an absolute URL');
  }
  // A trailing dot names the same host ("localhost." is localhost), so strip it before any check.
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');

  if (url.protocol !== 'https:') throw new ScheduleError(400, 'url must use https');
  if (url.username !== '' || url.password !== '') throw new ScheduleError(400, 'url must not contain credentials');
  if (url.port !== '') throw new ScheduleError(400, 'url must use the default https port');
  // WHATWG URL parsing normalizes every IPv4 spelling (decimal, hex, short) to dotted quads.
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) {
    throw new ScheduleError(400, 'url must use a host name, not an IP address');
  }
  if (!host.includes('.') || host === 'localhost' || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new ScheduleError(400, 'url must use a public host name');
  }
  url.hostname = host;
  url.hash = '';
  return url.toString();
}

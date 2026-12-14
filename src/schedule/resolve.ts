/**
 * Delivery-time check that a webhook host resolves only to public addresses.
 *
 * `validateTarget` can only judge the name; a public-looking name may resolve
 * to a loopback or private address (or be re-pointed after the schedule is
 * created). Before each delivery the host is resolved over DNS-over-HTTPS and
 * refused if any A/AAAA answer is non-public. A narrow window remains between
 * this lookup and the runtime's own resolution during `fetch`; this check
 * closes the common cases, not a deliberately racing resolver.
 */

const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
const DNS_TIMEOUT_MS = 5_000;
const TYPE_A = 1;
const TYPE_AAAA = 28;

export type HostCheck =
  | { readonly ok: true }
  /** `permanent` failures will not improve on retry (the host resolves to a non-public address). */
  | { readonly ok: false; readonly permanent: boolean; readonly reason: string };

/** IPv4 ranges that are not globally reachable (IANA special-purpose registry). */
const PRIVATE_V4: ReadonlyArray<readonly [base: number, bits: number]> = [
  [ipv4('0.0.0.0'), 8],
  [ipv4('10.0.0.0'), 8],
  [ipv4('100.64.0.0'), 10],
  [ipv4('127.0.0.0'), 8],
  [ipv4('169.254.0.0'), 16],
  [ipv4('172.16.0.0'), 12],
  [ipv4('192.0.0.0'), 24],
  [ipv4('192.0.2.0'), 24],
  [ipv4('192.168.0.0'), 16],
  [ipv4('198.18.0.0'), 15],
  [ipv4('198.51.100.0'), 24],
  [ipv4('203.0.113.0'), 24],
  [ipv4('224.0.0.0'), 4],
  [ipv4('240.0.0.0'), 4],
];

function ipv4(text: string): number {
  const parts = text.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return Number.NaN;
  return (((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) >>> 0;
}

export function isPrivateIPv4(text: string): boolean {
  const address = ipv4(text);
  if (Number.isNaN(address)) return true; // unparseable answers are not trusted
  return PRIVATE_V4.some(([base, bits]) => (address >>> (32 - bits)) === (base >>> (32 - bits)));
}

/** Expands an IPv6 address to eight 16-bit groups, or undefined if malformed. */
function ipv6Groups(text: string): number[] | undefined {
  let address = text.toLowerCase();
  let tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted?.[1]) {
    const v4 = ipv4(dotted[1]);
    if (Number.isNaN(v4)) return undefined;
    tail = [v4 >>> 16, v4 & 0xffff];
    address = address.slice(0, -dotted[1].length) + '0:0';
  }
  const halves = address.split('::');
  if (halves.length > 2) return undefined;
  const parse = (part: string | undefined): number[] => (part ? part.split(':').map((group) => Number.parseInt(group, 16)) : []);
  const head = parse(halves[0]);
  const rest = parse(halves[1]);
  const groups = halves.length === 2 ? [...head, ...new Array(8 - head.length - rest.length).fill(0), ...rest] : head;
  if (tail.length) groups.splice(6, 2, ...tail);
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return undefined;
  return groups;
}

export function isPrivateIPv6(text: string): boolean {
  const groups = ipv6Groups(text);
  if (!groups) return true;
  const [first = 0, , , , , sixth = 0, seventh = 0, eighth = 0] = groups;
  const allZeroBefore = (index: number): boolean => groups.slice(0, index).every((group) => group === 0);
  if (allZeroBefore(7) && (eighth === 0 || eighth === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) embed an IPv4 address.
  const embedded = `${seventh >>> 8}.${seventh & 0xff}.${eighth >>> 8}.${eighth & 0xff}`;
  if (allZeroBefore(5) && sixth === 0xffff) return isPrivateIPv4(embedded);
  if (first === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return isPrivateIPv4(embedded);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

interface DohAnswer {
  readonly type: number;
  readonly data: string;
}

async function lookup(fetcher: typeof fetch, host: string, type: number): Promise<DohAnswer[]> {
  const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`;
  const response = await fetcher(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(DNS_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`DNS lookup failed: HTTP ${response.status}`);
  const body = (await response.json()) as { Status?: number; Answer?: DohAnswer[] };
  if (body.Status !== 0 && body.Status !== 3) throw new Error(`DNS lookup failed: status ${body.Status}`);
  return (body.Answer ?? []).filter((answer) => answer.type === type);
}

/** Resolves `host` and reports whether every address it resolves to is public. Never throws. */
export async function checkPublicHost(host: string, fetcher: typeof fetch): Promise<HostCheck> {
  let answers: DohAnswer[];
  try {
    const [v4, v6] = await Promise.all([lookup(fetcher, host, TYPE_A), lookup(fetcher, host, TYPE_AAAA)]);
    answers = [...v4, ...v6];
  } catch (error) {
    return { ok: false, permanent: false, reason: error instanceof Error ? error.message : 'DNS lookup failed' };
  }
  if (answers.length === 0) return { ok: false, permanent: false, reason: `${host} has no A or AAAA records` };
  const blocked = answers.find((answer) => (answer.type === TYPE_A ? isPrivateIPv4(answer.data) : isPrivateIPv6(answer.data)));
  if (blocked) return { ok: false, permanent: true, reason: `${host} resolves to a non-public address (${blocked.data})` };
  return { ok: true };
}

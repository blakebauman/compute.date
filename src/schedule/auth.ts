/** Bearer-token check for the scheduling surface. */

export type Authorization = 'authorized' | 'denied' | 'disabled';

const encoder = new TextEncoder();

/**
 * Compares two strings without leaking where they differ. Hashing first
 * gives equal-length inputs, so length is not leaked either.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all(
    [a, b].map(async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))),
  );
  if (!left || !right) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

/**
 * `disabled` when no token is configured: scheduling fails closed rather
 * than becoming an open relay.
 */
export async function authorize(request: Request, expectedToken: string | undefined): Promise<Authorization> {
  if (!expectedToken) return 'disabled';
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match?.[1]) return 'denied';
  return (await timingSafeEqual(match[1], expectedToken)) ? 'authorized' : 'denied';
}

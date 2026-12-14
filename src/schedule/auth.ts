/**
 * API keys for the scheduling surface (REST and MCP).
 *
 * Keys come from two secrets, either or both of which may be set:
 *
 * - `SCHEDULER_TOKEN`: a single key with every scope, id `default`.
 * - `SCHEDULER_KEYS`: a JSON array of `{ "id", "sha256", "scopes", "tenant"? }`,
 *   where `sha256` is the hex SHA-256 of the key. Only hashes are stored, so
 *   the secret never holds a usable key.
 *
 * Schedules belong to a tenant (a key's `tenant`, defaulting to its id; the
 * `SCHEDULER_TOKEN` key's tenant is `default`). Keys of one tenant share its
 * schedules, quota, and idempotency keys, so rotating means adding a new key
 * with the same tenant, moving clients over, then removing the old key.
 *
 * With no keys configured, scheduling is disabled (fails closed).
 */

export const SCOPES = ['schedule:read', 'schedule:write'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Principal {
  readonly keyId: string;
  /** Owner of the schedules this key creates and can see. */
  readonly tenant: string;
  readonly scopes: ReadonlySet<Scope>;
}

export type Authentication =
  | { readonly status: 'authenticated'; readonly principal: Principal }
  | { readonly status: 'denied' }
  | { readonly status: 'disabled' };

export interface KeyEnv {
  readonly SCHEDULER_TOKEN?: string;
  readonly SCHEDULER_KEYS?: string;
}

interface StoredKey {
  readonly id: string;
  readonly tenant: string;
  readonly hash: Uint8Array;
  readonly scopes: ReadonlySet<Scope>;
}

const encoder = new TextEncoder();
const KEY_ID = /^[A-Za-z0-9_.-]{1,64}$/;

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function fromHex(hex: string): Uint8Array | undefined {
  if (!/^[0-9a-f]{64}$/.test(hex)) return undefined;
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

/** Constant-time comparison of two equal-length byte arrays. */
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}

/**
 * Compares two strings without leaking where they differ. Hashing first
 * gives equal-length inputs, so length is not leaked either.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  return bytesEqual(left, right);
}

/** Parses `SCHEDULER_KEYS`. Invalid entries are skipped and reported, never trusted. */
export function parseKeys(json: string | undefined): StoredKey[] {
  if (!json?.trim()) return [];
  let entries: unknown;
  try {
    entries = JSON.parse(json);
  } catch {
    console.error('SCHEDULER_KEYS is not valid JSON; no keys from it are accepted');
    return [];
  }
  if (!Array.isArray(entries)) {
    console.error('SCHEDULER_KEYS must be a JSON array; no keys from it are accepted');
    return [];
  }
  const keys: StoredKey[] = [];
  entries.forEach((entry: unknown, index) => {
    const { id, sha256: hex, scopes, tenant } = (entry ?? {}) as { id?: unknown; sha256?: unknown; scopes?: unknown; tenant?: unknown };
    const hash = typeof hex === 'string' ? fromHex(hex.toLowerCase()) : undefined;
    const validScopes = Array.isArray(scopes) && scopes.length > 0 && scopes.every((scope) => SCOPES.includes(scope as Scope));
    const validTenant = tenant === undefined || (typeof tenant === 'string' && KEY_ID.test(tenant));
    if (typeof id !== 'string' || !KEY_ID.test(id) || !hash || !validScopes || !validTenant) {
      console.error(
        `SCHEDULER_KEYS entry ${index} is invalid (needs id, 64-hex sha256, scopes from ${SCOPES.join(', ')}, and an optional tenant); skipped`,
      );
      return;
    }
    keys.push({ id, tenant: (tenant as string | undefined) ?? id, hash, scopes: new Set(scopes as Scope[]) });
  });
  return keys;
}

// Secrets are fixed for the life of an isolate, so parsed keys are cached by value.
let cache: { readonly source: string; readonly keys: readonly StoredKey[] } | undefined;

async function configuredKeys(env: KeyEnv): Promise<readonly StoredKey[]> {
  const source = `${env.SCHEDULER_TOKEN ?? ''}\u0000${env.SCHEDULER_KEYS ?? ''}`;
  if (cache?.source === source) return cache.keys;
  const keys = parseKeys(env.SCHEDULER_KEYS);
  if (env.SCHEDULER_TOKEN) {
    keys.unshift({ id: 'default', tenant: 'default', hash: await sha256(env.SCHEDULER_TOKEN), scopes: new Set(SCOPES) });
  }
  cache = { source, keys };
  return keys;
}

export async function schedulingEnabled(env: KeyEnv): Promise<boolean> {
  return (await configuredKeys(env)).length > 0;
}

/** Authenticates `Authorization: Bearer <key>` against the configured keys. */
export async function authenticate(request: Request, env: KeyEnv): Promise<Authentication> {
  const keys = await configuredKeys(env);
  if (keys.length === 0) return { status: 'disabled' };
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
  if (!match?.[1]) return { status: 'denied' };
  const presented = await sha256(match[1]);
  // Compare against every key so the time taken does not reveal which one matched.
  let found: StoredKey | undefined;
  for (const key of keys) if (bytesEqual(presented, key.hash) && !found) found = key;
  return found
    ? { status: 'authenticated', principal: { keyId: found.id, tenant: found.tenant, scopes: found.scopes } }
    : { status: 'denied' };
}

export const hasScope = (principal: Principal, scope: Scope): boolean => principal.scopes.has(scope);

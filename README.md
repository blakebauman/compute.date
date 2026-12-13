# compute.date

Date math as a URL, an MCP server for agents, and a webhook scheduler. One Cloudflare Worker.

```
$ curl https://compute.date/today+90d
2027-03-11

$ curl "https://compute.date/today..2027-06-30?cal=us&format=json"
{ "kind": "duration", "value": "P6M19D", "totalDays": 201, "businessDays": 137, ... }
```

The expression language is specified in [GRAMMAR.md](docs/GRAMMAR.md).

## Surfaces

| Path               | What it is                                                           | Auth         |
| ------------------ | -------------------------------------------------------------------- | ------------ |
| `/<expression>`    | Date math. Text by default, JSON or HTML by `Accept` or `?format=`.  | none         |
| `/mcp`             | MCP endpoint (stateless Streamable HTTP).                            | none / token |
| `/schedules[/:id]` | Scheduled webhooks.                                                  | bearer token |

### URL API

Query parameters: `tz` (default zone), `cal` (business calendar: `none`, `us`), `in` (display
zone for date-times), `format` (`text`, `json`, `html`).

Answers that do not read the clock (`/2026-12-11+90d`) are sent with a one-day `Cache-Control`;
anything involving `now` or `today` is `no-store`.

### MCP

Built on the official TypeScript SDK v2, `@modelcontextprotocol/server`. `src/mcp.ts` passes a
server factory to `createMcpHandler`, which builds a fresh `McpServer` per request, so the
endpoint is stateless and needs no session storage.

| Tool               | Purpose                                         | Needs scope      |
| ------------------ | ----------------------------------------------- | ---------------- |
| `compute_date`     | Evaluate an expression. Read-only.              | none             |
| `schedule_webhook` | POST to a URL at a future moment.               | `schedule:write` |
| `get_schedule`     | Status and delivery attempts.                   | `schedule:read`  |
| `cancel_schedule`  | Cancel a pending webhook.                       | `schedule:write` |

A tool is listed only when the connection's API key has its scope (see [API keys](#api-keys)).
A connection with an invalid key is refused with 401 rather than served the public tools.

Client configuration varies by client; for example, in a Claude Code `.mcp.json`:

```json
{ "mcpServers": { "compute-date": { "type": "http", "url": "https://compute.date/mcp" } } }
```

Add `"headers": { "Authorization": "Bearer <API key>" }` to enable the scheduling tools.

Browser-based clients are allowed through CORS. To accept browser calls only from named
origins, set `MCP_ALLOWED_ORIGINS` to a comma-separated list; requests with any other `Origin`
get 403.

### Scheduled webhooks

```
$ curl https://compute.date/schedules \
    -H "Authorization: Bearer $API_KEY" \
    -H "Idempotency-Key: order-1234" \
    -d '{ "at": "tomorrow+9h@America/Phoenix", "url": "https://example.com/hook", "payload": { "n": 1 } }'
```

`at` is an expression naming one moment, no more than 366 days ahead. `GET /schedules/:id`
reads a schedule and `DELETE /schedules/:id` cancels it.

- **Idempotency:** with an `Idempotency-Key` header (MCP: `idempotency_key`), repeating a create
  returns the original schedule with status 200 instead of creating another. Reusing a key with a
  different `url` or `payload` is a 409. Keys are scoped to the tenant and last as long as the
  schedule's record.
- **Quota:** each tenant may have at most `MAX_PENDING_SCHEDULES` (default 1000) schedules
  pending at once; more is a 429. Set it to `0` to turn the cap off.
- **Rate limits:** scheduling requests are limited per API key (`RATE_LIMIT_SCHEDULER`), and the
  URL API and unauthenticated MCP per client IP (`RATE_LIMIT_PUBLIC`). Both answer 429 with
  `Retry-After`. Limits are counted per Cloudflare location, so treat them as approximate; adjust
  or remove the bindings in `wrangler.jsonc`.

At the moment, the Worker sends:

```
POST <url>
x-compute-date-id: <schedule id>
x-compute-date-attempt: 1
x-compute-date-timestamp: <unix seconds>
x-compute-date-signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>" with SIGNING_SECRET>[,v1=<...>]

{ "id": "...", "scheduledFor": "2026-12-12T16:00:00.000Z", "attempt": 1, "payload": { "n": 1 } }
```

- **Retries:** network errors, 408, 429, and 5xx are retried after about 30 s, 2 min, 10 min,
  and 1 h (five attempts in total), each varied by up to 20% so retries do not arrive in bursts.
  A longer `Retry-After` from the receiver is honored, up to 1 h. Other statuses, including
  redirects, fail immediately.
- **Delivery is at-least-once.** Deduplicate on `x-compute-date-id` if acting twice is harmful.
- **Targets** must be `https` on the default port with a public host name: no IP addresses,
  credentials, or internal suffixes (`.local`, `.internal`, `.corp`, `.home`, `.arpa`, and
  similar). Before each attempt the host is resolved over DNS-over-HTTPS; if any address it
  resolves to is private, loopback, link-local, or otherwise non-public, the schedule fails
  without a request being sent. A DNS failure is retried. Set `WEBHOOK_DNS_CHECK` to `off` to
  skip this check.

#### Verifying deliveries

Recompute the HMAC over `<x-compute-date-timestamp>.<raw body>` with your copy of the signing
secret and accept the request if it matches **any** `v1=` entry in the signature header. Reject
timestamps more than 5 minutes from your clock to block replays.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, headers, rawBody, toleranceSeconds = 300) {
  const timestamp = Number(headers['x-compute-date-timestamp']);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'));
  return headers['x-compute-date-signature']
    .split(',')
    .map((entry) => Buffer.from(entry.trim().replace(/^v1=/, '')))
    .some((candidate) => candidate.length === expected.length && timingSafeEqual(candidate, expected));
}
```

To rotate the signing secret: set the current value as `SIGNING_SECRET_PREVIOUS` and a new value
as `SIGNING_SECRET`. Deliveries then carry one signature for each secret. Update your receivers to
the new secret, then delete `SIGNING_SECRET_PREVIOUS`.
- **Retention:** a finished schedule stays readable for 7 days, then its storage is erased.

Each schedule is one Durable Object (`src/schedule/object.ts`): its alarm is the timer and its
storage is the record.

### API keys

Scheduling needs an API key, sent as `Authorization: Bearer <key>`. Keys come from two secrets;
set either or both:

- `SCHEDULER_TOKEN`: one key with every scope, in tenant `default`.
- `SCHEDULER_KEYS`: a JSON array of keys, stored as SHA-256 hashes so the secret never holds a
  usable key:

  ```json
  [
    { "id": "billing-prod", "sha256": "<hex sha256 of the key>", "scopes": ["schedule:read", "schedule:write"], "tenant": "billing" },
    { "id": "billing-dash", "sha256": "<hex sha256 of the key>", "scopes": ["schedule:read"], "tenant": "billing" }
  ]
  ```

  Generate a key and its hash with `KEY=$(openssl rand -hex 32); printf %s "$KEY" | shasum -a 256`.

| Scope            | Allows                                  |
| ---------------- | --------------------------------------- |
| `schedule:read`  | `GET /schedules/:id`, `get_schedule`    |
| `schedule:write` | create and cancel                       |

A schedule belongs to the tenant of the key that created it (a key without `tenant` is its own
tenant). Keys of the same tenant share its schedules, quota, and idempotency keys; other tenants
get 404. To rotate a key, add a new entry with the same `tenant`, move clients to it, then remove
the old entry. Invalid entries are logged and ignored. With no keys configured, scheduling
answers 503.

### Observability

Notable events are logged as one JSON object per line (Workers Logs indexes the fields):
`schedule_created`, `schedule_cancelled`, `delivery_attempt`, `schedule_delivered`,
`schedule_failed`, `quota_exceeded`, `rate_limited`, `auth_denied`, `alarm_error`,
`mcp_tool_error`, `unhandled_error`, and `watchdog_rearmed`. Logs carry key ids and tenants,
never keys or payloads.

The same events are written to the Workers Analytics Engine dataset `compute_date` (binding
`METRICS`): `index1`/`blob1` is the event name, `blob2` the key id, `blob3` the outcome or
detail. Remove the binding to stop writing them. Unexpected errors return 500 with a request id
(the Cloudflare Ray ID) that matches the `unhandled_error` log line.

### Schedule redundancy (optional)

Off by default. When `SCHEDULE_REDUNDANCY` is `on`:

- Each schedule's id, status, and times (never its URL or payload) are copied to a D1 table,
  `SCHEDULE_INDEX`. Copy failures are logged and never fail a request.
- Every 5 minutes, a cron trigger looks for pending schedules whose delivery is more than
  5 minutes overdue and re-arms them, and corrects any index rows that fell out of date.

To turn it on for a deployment:

```
pnpm exec wrangler d1 create compute-date-schedules
```

Add the binding the command prints to `wrangler.jsonc`, with `"binding": "SCHEDULE_INDEX"` and
`"migrations_dir": "migrations"`, set `"SCHEDULE_REDUNDANCY": "on"` under `vars`, then:

```
pnpm exec wrangler d1 migrations apply SCHEDULE_INDEX --remote
pnpm run deploy
```

If the flag is `on` but the binding is missing, the Worker logs an error and runs as if the flag
were off. Schedules created before the flag was turned on are not in the index until they next
change state.

## Setup

```
pnpm install
cp .dev.vars.example .dev.vars    # local secrets
pnpm dev

pnpm test                          # both suites below
pnpm test:unit                     # engine and scheduler logic (Node's test runner via tsx)
pnpm test:workers                  # integration tests in the Workers runtime (Vitest)
pnpm typecheck                     # generates Workers types, then tsc
```

Deploy:

```
pnpm exec wrangler secret put SIGNING_SECRET     # long random string; signs deliveries
pnpm exec wrangler secret put SCHEDULER_KEYS     # and/or SCHEDULER_TOKEN; see API keys
pnpm run deploy
```

`wrangler.jsonc` binds the Worker to `compute.date` as a custom domain, which requires the zone
to be on the same Cloudflare account. Scheduling stays disabled (HTTP 503) until the signing
secret and at least one API key are set.

| Variable                | Default | Effect                                                         |
| ----------------------- | ------- | -------------------------------------------------------------- |
| `MAX_PENDING_SCHEDULES` | `1000`  | Pending schedules per tenant; `0` turns the cap off.           |
| `WEBHOOK_DNS_CHECK`     | `on`    | `off` skips the delivery-time DNS check of webhook hosts.      |
| `MCP_ALLOWED_ORIGINS`   | unset   | Comma-separated browser origins allowed to call `/mcp`.        |
| `SCHEDULE_REDUNDANCY`   | `off`   | `on` turns on the schedule index and watchdog (see above).     |

On the Workers Paid plan you can also cap CPU time per request by uncommenting `limits.cpu_ms` in
`wrangler.jsonc`.

## Layout

```
src/core/        the date engine: parser, civil and zone arithmetic, calendars. No dependencies.
src/http/        the URL API and its text/HTML rendering. Web-standard Request/Response only.
src/schedule/    target validation and delivery-time DNS checks (resolve.ts), signing and retries,
                 API keys (auth.ts), the schedule and quota Durable Objects, the REST routes,
                 and the optional index and watchdog (redundancy.ts).
src/observability.ts  structured logs and Analytics Engine events.
test/, test-workers/  unit tests (Node) and integration tests (Workers runtime).
migrations/      D1 schema for the optional schedule index.
src/mcp.ts       MCP tools.
src/index.ts     Worker entry point and routing.
```

The engine uses integer calendar arithmetic and `Intl.DateTimeFormat` for zone offsets, not
`Temporal`, so it behaves the same on Workers, Node, and in browsers without a polyfill.

## Known limits of version 1

- **Static API keys.** Keys are configured as a secret; there is no OAuth or self-service key
  issuance.
- **No schedule listing.** Schedules are addressable only by id; listing needs an index (D1).
- **No recurrence.** One schedule fires once.

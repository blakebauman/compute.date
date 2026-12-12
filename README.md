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

| Tool               | Purpose                                         | Needs token |
| ------------------ | ----------------------------------------------- | ----------- |
| `compute_date`     | Evaluate an expression. Read-only.              | no          |
| `schedule_webhook` | POST to a URL at a future moment.               | yes         |
| `get_schedule`     | Status and delivery attempts.                   | yes         |
| `cancel_schedule`  | Cancel a pending webhook.                       | yes         |

Client configuration varies by client; for example, in a Claude Code `.mcp.json`:

```json
{ "mcpServers": { "compute-date": { "type": "http", "url": "https://compute.date/mcp" } } }
```

Add `"headers": { "Authorization": "Bearer <SCHEDULER_TOKEN>" }` to enable the scheduling tools.

### Scheduled webhooks

```
$ curl https://compute.date/schedules \
    -H "Authorization: Bearer $SCHEDULER_TOKEN" \
    -d '{ "at": "tomorrow+9h@America/Phoenix", "url": "https://example.com/hook", "payload": { "n": 1 } }'
```

`at` is an expression naming one moment, no more than 366 days ahead. `GET /schedules/:id`
reads a schedule and `DELETE /schedules/:id` cancels it.

At the moment, the Worker sends:

```
POST <url>
x-compute-date-id: <schedule id>
x-compute-date-attempt: 1
x-compute-date-timestamp: <unix seconds>
x-compute-date-signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>" with SIGNING_SECRET>

{ "id": "...", "scheduledFor": "2026-12-12T16:00:00.000Z", "attempt": 1, "payload": { "n": 1 } }
```

- **Retries:** network errors, 408, 429, and 5xx are retried after 30 s, 2 min, 10 min, and 1 h
  (five attempts in total). Other statuses, including redirects, fail immediately.
- **Delivery is at-least-once.** Deduplicate on `x-compute-date-id` if acting twice is harmful.
- **Targets** must be `https` on the default port with a public host name: no IP addresses,
  credentials, or internal suffixes.
- **Retention:** a finished schedule stays readable for 7 days, then its storage is erased.

Each schedule is one Durable Object (`src/schedule/object.ts`): its alarm is the timer and its
storage is the record.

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

pnpm test                          # unit tests (Node's test runner via tsx)
pnpm typecheck                 # generates Workers types, then tsc
```

Deploy:

```
pnpm exec wrangler secret put SCHEDULER_TOKEN    # long random string; authorizes scheduling
pnpm exec wrangler secret put SIGNING_SECRET     # long random string; signs deliveries
pnpm run deploy
```

`wrangler.jsonc` binds the Worker to `compute.date` as a custom domain, which requires the zone
to be on the same Cloudflare account. Scheduling stays disabled (HTTP 503) until both secrets
are set.

## Layout

```
src/core/        the date engine: parser, civil and zone arithmetic, calendars. No dependencies.
src/http/        the URL API and its text/HTML rendering. Web-standard Request/Response only.
src/schedule/    target validation, signing and retries, the Durable Object, the REST routes,
                 and the optional index and watchdog (redundancy.ts).
migrations/      D1 schema for the optional schedule index.
src/mcp.ts       MCP tools.
src/index.ts     Worker entry point and routing.
```

The engine uses integer calendar arithmetic and `Intl.DateTimeFormat` for zone offsets, not
`Temporal`, so it behaves the same on Workers, Node, and in browsers without a polyfill.

## Known limits of version 1

- **One tenant.** A single bearer token authorizes all scheduling. Opening scheduling to the
  public needs per-key tokens, quotas, and abuse handling first.
- **No schedule listing.** Schedules are addressable only by id; listing needs an index (D1).
- **No recurrence.** One schedule fires once.

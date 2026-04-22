# Chat App — Project Context for Claude Code

A minimal chat API + vanilla JS UI built to exercise the **IAAA** (Identification, Authentication, Authorization, Accountability) security pillars with modern REST practices. This is a learning project — the owner (Scott) is an experienced senior engineer who knows SQL well, dislikes ORMs, dislikes React, and values idempotent well-commented cross-platform code.

## Stack (non-negotiable — already chosen after deliberation)

| Layer | Choice | Why |
|---|---|---|
| Proxy | Caddy 2 | Auto-HTTPS, HTTP/3, SSE-friendly |
| API | Node 22 + Hono + TypeScript | Hono is lean, TS-first, runtime-agnostic |
| DB | Postgres 17 via `postgres.js` tagged templates | **No ORM.** SQL is written by hand. |
| Cache | Redis 7 (ephemeral, `--save ""`) | Refresh tokens, rate limits, idempotency, SSE fanout |
| Auth | Argon2id (`argon2` pkg) + JWT access (`jose`) + opaque refresh in Redis | 2026 defaults |
| Observability | OpenTelemetry → Jaeger; Pino logs with trace_id injection | Wired from day one |
| Orchestration | Colima + Docker Compose | No k8s, no Docker Desktop |
| Toolchain | mise | Pins node/pnpm, defines tasks |
| Frontend | Vanilla ES modules + `lodash-es/fp` from esm.sh | **No React, no build step.** |

## IAAA mapping (this is the whole point of the project)

- **Identification** → `users.username` / `users.email` (both `citext`)
- **Authentication** → `users.password_hash` (argon2id), `login_events` table logs every attempt incl. failures
- **Authorization** → `chat_members` is THE authorization boundary. Every `/chats/:id/*` request checks `(user_id, chat_id)` membership via one middleware. This is intentionally simple.
- **Accountability** → `audit_log` table with `trace_id`, soft deletes (`deleted_at`), `edited_at`. Every mutation writes an audit row.

## What's done

- `docker-compose.yml` — postgres, redis, jaeger
- `Caddyfile` — `chat.localhost` TLS, `/api/events*` with `flush_interval -1` for SSE
- `.mise.toml` — tools + env + tasks (`mise run up`, `migrate`, `dev`, `nuke`)
- `migrations/001_init.sql` — full schema. Notable bits:
  - `direct_chat_pairs` table enforces 1:1 chat uniqueness with canonical ordering (`user_a < user_b`)
  - Unique partial index on `messages(sender_id, idempotency_key)` where key is not null
  - `audit_log.trace_id` column to join with OTel traces
- `api/package.json` + `tsconfig.json` — deps chosen, TS strict mode
- `api/src/config.ts` — zod-validated env, TTL constants (access 15m, refresh 30d, idempotency 24h)
- `api/src/telemetry.ts` — OTel SDK, **must be imported first** in server.ts
- `api/src/logger.ts` — Pino with `mixin()` that pulls trace_id from the active OTel span
- `api/src/db/index.ts` — postgres.js client (10 conns), snake_case columns kept as-is
- `api/src/db/migrate.ts` — hand-rolled migration runner tracking `_migrations` table
- `api/src/db/redis.ts` — ioredis with separate pub/sub connection
- `api/src/types.ts` — hand-written domain types + Hono `ContextVariableMap` declaration

## What's left to build (in order)

### 1. Auth module (`api/src/auth/`)

- `password.ts` — argon2id hash + verify. Use `argon2.argon2id` with memoryCost ≥ 19456, timeCost ≥ 2.
- `tokens.ts` — JWT access tokens via `jose` (HS256 is fine for single-service; EdDSA if you want to be fancy). Refresh tokens are **opaque random strings** (`crypto.randomBytes(32).toString('base64url')`), NOT JWTs. Store in Redis as `refresh:<jti>` → `{user_id, family_id}` with TTL. The family_id is key to the theft-detection pattern below.
- `cookies.ts` — helpers to set/clear httpOnly Secure cookies. Access cookie SameSite=Lax, refresh cookie SameSite=Strict and `path=/api/auth/refresh`.

**Refresh rotation theft detection** (the one subtle piece):
- Every refresh issues a new token and deletes the old one's Redis key.
- Each token carries a `family_id` in its Redis payload.
- If a refresh arrives with a token whose Redis key is gone BUT the family is still active → this is replay of a stolen token. Revoke the entire family (`SCAN` + `DEL` all keys with that family_id) and force re-login.
- Track active families per-user in a Redis set `user:families:<user_id>` so you can enumerate on logout-all.

### 2. Middleware chain (`api/src/middleware/`)

Four layers, applied in this order:

1. `requestContext.ts` — generates requestId, extracts IP + user-agent, puts them on the Hono context. Starts an OTel span named `http.<method> <route>`.
2. `authenticate.ts` — reads access cookie, verifies JWT, sets `c.set('userId', ...)`. 401 on failure. Skip for `/api/auth/login`, `/register`, `/refresh`, `/health`.
3. `authorize.ts` — factory: `authorizeChat()` reads `:id` param, runs `select 1 from chat_members where chat_id=$1 and user_id=$2`, 403 on miss. **This is the entire authorization model.** Cache results for the request lifetime only.
4. `audit.ts` — wraps mutation handlers. After success, inserts an audit_log row with the active trace_id from OTel. Use a helper that takes `(action, resourceType, resourceId, previousValue?, newValue?)`.

### 3. Routes (`api/src/routes/`)

All use Zod via `@hono/zod-validator` for body/query parsing. All errors return RFC 9457 Problem Details (`application/problem+json`).

- `auth.ts` — POST register/login/logout/refresh, POST password/reset (stub the email). Rate limit login by IP and username via Redis token bucket.
- `users.ts` — GET /me, PATCH /me, GET /:id, GET /search?q= (trigram or `ilike '%q%'` with a limit)
- `chats.ts` — POST (direct or group; direct uses the pair table to dedup), GET list, GET /:id, PATCH, DELETE, member CRUD. Creating a direct chat: sort the two user ids, upsert into `direct_chat_pairs` with `on conflict do nothing returning chat_id` — if nothing returned, select the existing row.
- `messages.ts` — cursor pagination (`?before=<iso>&limit=50`), POST requires `Idempotency-Key` header. Idempotency: check `idempotency:<user_id>:<key>` in Redis first; if hit, return cached message. On insert, the unique index on `(sender_id, idempotency_key)` is the belt-and-braces fallback.
- `events.ts` — SSE endpoint `GET /api/events`. Subscribes to Redis pub/sub channels for every chat the user is a member of. On message insert, publish to `chat:<chat_id>`. Use `flush_interval -1` via Caddy (already done).

### 4. Server wiring (`api/src/server.ts`)

```ts
import './telemetry.ts'  // MUST be first import
import { Hono } from 'hono'
// ...
```

Graceful shutdown: SIGTERM → close http server → close db → close redis → OTel shutdown.

### 5. Frontend (`web/`)

- `index.html` — tiny: login form, chat list column, message pane. Semantic HTML. A little CSS.
- `app.js` — ES module, no build step. Patterns:
  - Single state object: `let state = { user, chats, activeChat, messages }`. `setState(patch)` merges and calls `render(state)`.
  - Render functions are pure `(state) => Node`. Rebuild the relevant subtree; browsers are fast enough.
  - Event delegation: ONE listener on the document, switch on `e.target.dataset.action`.
  - `EventSource('/api/events')` for incoming messages, with reconnect-on-error.
  - Use `lodash-es/fp` from `https://esm.sh/lodash-es/fp` for `pipe`, `groupBy`, `sortBy`.
  - Send with `Idempotency-Key: crypto.randomUUID()` on every message POST so retries are safe.

## Conventions Scott cares about

- **No hidden magic.** If an ORM would do it, do it explicitly in SQL instead.
- **Comment the *why*, not the *what*.** Especially in SQL and security-sensitive code.
- **Idempotent scripts.** Migrations and setup steps should be safely re-runnable.
- **Cross-platform.** macOS primary, Linux secondary. No Bash-only features when POSIX works.
- **Long-form flags.** `curl --location --fail` not `curl -Lf`. Same in shell scripts.
- **Trace everything.** If you add a new code path, make sure it's inside an OTel span or contributes attributes to one.

## How to run

```bash
mise install              # installs pinned node + pnpm
mise run up               # postgres, redis, jaeger
cd api && pnpm install
mise run migrate
mise run dev              # API on :3000
caddy run                 # from repo root, serves https://chat.localhost
```

Jaeger UI: http://localhost:16686

## Build order recommendation

1. Auth module → hit `/api/auth/register` + `/login` with curl, verify cookies + login_events row
2. requestContext + authenticate middleware → hit `/api/users/me`, verify JWT cookie flow
3. authorize + audit middleware + chats routes → create chat, list chats, verify audit_log rows
4. messages routes with idempotency → verify duplicate POST with same Idempotency-Key returns same message
5. SSE events → open 2 curl streams, post a message, verify fanout
6. Frontend — build it last, by which point the API is proven
7. Verify in Jaeger that every request shows the full middleware chain as nested spans

Each step testable with curl before moving on. Don't build the UI first.

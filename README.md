# chat

A learning project: minimal chat app exercising IAAA security pillars with modern REST practices (2026).

See [CLAUDE.md](./CLAUDE.md) for full design context.

## Quickstart

```bash
# One-time
mise install
cd api && pnpm install && cd ..

# Every session
mise run up         # postgres, redis, jaeger (docker compose)
mise run migrate    # apply SQL migrations
mise run dev        # API on :3000 (in one terminal)
caddy run           # https://chat.localhost (in another)
```

Open:
- App: https://chat.localhost
- Jaeger: http://localhost:16686

## Stack

Caddy · Node 22 · Hono · TypeScript · Postgres 17 (postgres.js, no ORM) · Redis 7 · Argon2id · JWT (jose) · OpenTelemetry · Pino · Vanilla JS + lodash/fp

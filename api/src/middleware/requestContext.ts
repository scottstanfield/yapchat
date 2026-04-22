import { randomUUID } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'

// Runs first. Extracts request metadata and stashes it on the Hono context
// so downstream handlers/middleware (audit, rate limit, logs) can read it
// without re-parsing headers.
//
// We rely on Caddy to set X-Forwarded-For. If it's missing, fall back to
// the connection remote address (Bun/Node exposes it via c.env).
export const requestContext: MiddlewareHandler = async (c, next) => {
  const requestId = c.req.header('x-request-id') ?? randomUUID()
  const xff = c.req.header('x-forwarded-for')
  const ip = xff?.split(',')[0]?.trim() ?? c.req.header('x-real-ip') ?? 'unknown'
  const userAgent = c.req.header('user-agent') ?? ''

  c.set('requestId', requestId)
  c.set('ip', ip)
  c.set('userAgent', userAgent)

  // Echo the request id on the response so clients can quote it when
  // reporting issues. Pairs with the one Pino logs via the OTel mixin.
  c.header('x-request-id', requestId)

  // OTel auto-instrumentation already creates an http server span for us,
  // so we don't need to start one manually here. It would just duplicate.
  await next()
}

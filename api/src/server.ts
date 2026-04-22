import './telemetry.ts' // MUST be first import — lets auto-instrumentation patch modules as they load.

import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { env } from './config.ts'
import { logger } from './logger.ts'
import { closeDb } from './db/index.ts'
import { closeRedis } from './db/redis.ts'
import { requestContext } from './middleware/requestContext.ts'
import { problem } from './lib/problem.ts'
import { authRoutes } from './routes/auth.ts'
import { usersRoutes } from './routes/users.ts'

const app = new Hono()

// Global error handler → RFC 9457. Logs the underlying error so we keep a
// real stack trace in Pino while the client gets a sanitized shape.
app.onError((err, c) => {
  logger.error({ err, request_id: c.get('requestId') }, 'unhandled error')
  return problem(c, 500, 'Internal Server Error')
})

app.notFound(c => problem(c, 404, 'Not Found'))

// Request context runs on every request.
app.use('*', requestContext)

app.get('/health', c => c.json({ ok: true }))

app.route('/api/auth', authRoutes)
app.route('/api/users', usersRoutes)

const server = serve({ fetch: app.fetch, port: env.PORT }, info => {
  logger.info({ port: info.port, env: env.NODE_ENV }, 'api listening')
})

// Graceful shutdown. Order matters: stop accepting requests → drain db →
// close redis → let OTel flush (shutdown hook already registered in telemetry.ts).
async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down')
  server.close()
  try {
    await closeDb()
    await closeRedis()
  } catch (err) {
    logger.error({ err }, 'error during shutdown')
  }
  // telemetry.ts handles its own SIGTERM; for SIGINT we just exit.
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

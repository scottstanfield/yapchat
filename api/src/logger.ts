import pino from 'pino'
import { trace } from '@opentelemetry/api'
import { env } from './config.ts'

export const logger = pino({
  level: env.NODE_ENV === 'production' ? 'info' : 'debug',
  // Attach the active span's trace_id/span_id to every log line.
  // This is how you click a log in Loki and jump to the trace in Jaeger.
  mixin() {
    const span = trace.getActiveSpan()
    if (!span) return {}
    const ctx = span.spanContext()
    return { trace_id: ctx.traceId, span_id: ctx.spanId }
  },
  ...(env.NODE_ENV !== 'production' && {
    transport: { target: 'pino-pretty', options: { colorize: true } },
  }),
})

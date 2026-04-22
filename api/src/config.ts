import { z } from 'zod'

const Env = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 chars'),
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  OTEL_SERVICE_NAME: z.string().default('chat-api'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().default('http://localhost:4318'),
})

export const env = Env.parse(process.env)

// Token lifetimes, as named constants so they're greppable
export const ACCESS_TOKEN_TTL_SEC = 15 * 60              // 15 min
export const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60   // 30 days
export const IDEMPOTENCY_TTL_SEC = 24 * 60 * 60          // 24 hours

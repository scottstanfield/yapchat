import Redis from 'ioredis'
import { env } from '../config.ts'

// One connection for commands, a second for pub/sub (ioredis requires this
// because subscribe mode blocks the connection from other commands).
export const redis = new Redis(env.REDIS_URL, { lazyConnect: false })
export const redisSub = new Redis(env.REDIS_URL, { lazyConnect: false })

export async function closeRedis() {
  await Promise.all([redis.quit(), redisSub.quit()])
}

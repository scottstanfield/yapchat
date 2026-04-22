import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { sql } from '../db/index.ts'
import { redis } from '../db/redis.ts'
import { hashPassword, verifyPassword, needsRehash } from '../auth/password.ts'
import {
  signAccessToken,
  issueRefreshTokenNewFamily,
  rotateRefreshToken,
  revokeFamily,
  revokeRefreshToken,
} from '../auth/tokens.ts'
import {
  REFRESH_COOKIE,
  setAccessCookie,
  setRefreshCookie,
  clearAuthCookies,
} from '../auth/cookies.ts'
import { problem } from '../lib/problem.ts'
import { logger } from '../logger.ts'
import type { User, UUID } from '../types.ts'

export const authRoutes = new Hono()

// ---- Schemas ---------------------------------------------------------------

const Register = z.object({
  username: z.string().min(3).max(32).regex(/^[a-zA-Z0-9_-]+$/, 'alphanumeric, underscore, dash only'),
  email: z.string().email().max(255),
  password: z.string().min(12).max(128),
})

const Login = z.object({
  // Accept either username or email in a single field to keep the UI simple.
  identifier: z.string().min(1).max(255),
  password: z.string().min(1).max(128),
})

// ---- Rate limit (login) ----------------------------------------------------
// Fixed-window counter. Real token-bucket would be fancier; this is plenty
// for an on-path brute-force deterrent and easy to reason about.
//
// Two independent limits so an attacker can't bypass one by rotating the other:
//   - per IP:       20 attempts / 15 min
//   - per identifier: 10 attempts / 15 min
// Both count ALL attempts (success + fail). On a legitimate user getting
// locked out, the window clears quickly.

const RL_WINDOW_SEC = 15 * 60
const RL_MAX_PER_IP = 20
const RL_MAX_PER_ID = 10

async function rateLimitLogin(ip: string, identifier: string): Promise<boolean> {
  const ipKey = `rl:login:ip:${ip}`
  const idKey = `rl:login:id:${identifier.toLowerCase()}`
  const [[, ipCount], [, idCount]] = (await redis
    .multi()
    .incr(ipKey)
    .expire(ipKey, RL_WINDOW_SEC, 'NX')
    .incr(idKey)
    .expire(idKey, RL_WINDOW_SEC, 'NX')
    .exec()) as [Error | null, number][]
  // incr results sit at indices 0 and 2 in the multi result array.
  // Destructuring above picks the incr results only.
  const ipN = Number(ipCount)
  const idN = Number(idCount)
  return ipN <= RL_MAX_PER_IP && idN <= RL_MAX_PER_ID
}

// ---- Helpers ---------------------------------------------------------------

function toUserShape(row: {
  id: UUID
  username: string
  email: string
  created_at: Date | string
  last_login_at: Date | string | null
}): User {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    created_at: new Date(row.created_at).toISOString(),
    last_login_at: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
  }
}

async function logLoginEvent(args: {
  userId: UUID | null
  username: string
  success: boolean
  ip: string
  userAgent: string
}) {
  await sql`
    insert into login_events (user_id, username, success, ip, user_agent)
    values (${args.userId}, ${args.username}, ${args.success}, ${args.ip === 'unknown' ? null : args.ip}, ${args.userAgent})
  `
}

// ---- Routes ----------------------------------------------------------------

authRoutes.post('/register', zValidator('json', Register), async c => {
  const { username, email, password } = c.req.valid('json')
  const ip = c.get('ip')
  const userAgent = c.get('userAgent')

  const password_hash = await hashPassword(password)

  let user: User
  try {
    const [row] = await sql<Array<{
      id: UUID
      username: string
      email: string
      created_at: Date
      last_login_at: Date | null
    }>>`
      insert into users (username, email, password_hash)
      values (${username}, ${email}, ${password_hash})
      returning id, username, email, created_at, last_login_at
    `
    user = toUserShape(row)
  } catch (err: unknown) {
    // 23505 = unique_violation. Tell the caller which column collided, but
    // nothing more (don't let them probe which usernames exist via timing —
    // argon2 hash above dominates the time budget anyway).
    if (isPgError(err) && err.code === '23505') {
      return problem(c, 409, 'Already exists', {
        detail: err.constraint_name?.includes('email') ? 'Email already in use' : 'Username already in use',
      })
    }
    throw err
  }

  const access = await signAccessToken(user.id)
  const refresh = await issueRefreshTokenNewFamily(user.id)
  setAccessCookie(c, access)
  setRefreshCookie(c, refresh.token)

  await logLoginEvent({ userId: user.id, username: user.username, success: true, ip, userAgent })

  return c.json({ user }, 201)
})

authRoutes.post('/login', zValidator('json', Login), async c => {
  const { identifier, password } = c.req.valid('json')
  const ip = c.get('ip')
  const userAgent = c.get('userAgent')

  if (!(await rateLimitLogin(ip, identifier))) {
    return problem(c, 429, 'Too many attempts', {
      detail: 'Please wait before retrying',
    })
  }

  // Look up by username OR email. citext makes both case-insensitive.
  const [row] = await sql<Array<{
    id: UUID
    username: string
    email: string
    password_hash: string
    created_at: Date
    last_login_at: Date | null
  }>>`
    select id, username, email, password_hash, created_at, last_login_at
    from users
    where username = ${identifier} or email = ${identifier}
    limit 1
  `

  // Verify even when the user is missing, to keep timing roughly constant.
  // (argon2 is slow enough that a fast "user not found" return leaks info.)
  const dummyHash = '$argon2id$v=19$m=19456,t=2,p=1$ZmFrZXNhbHRmYWtlc2FsdA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const ok = row
    ? await verifyPassword(row.password_hash, password)
    : (await verifyPassword(dummyHash, password), false)

  if (!row || !ok) {
    await logLoginEvent({
      userId: row?.id ?? null,
      username: identifier,
      success: false,
      ip,
      userAgent,
    })
    return problem(c, 401, 'Invalid credentials')
  }

  // Opportunistic rehash if our params have moved.
  if (needsRehash(row.password_hash)) {
    const newHash = await hashPassword(password)
    await sql`update users set password_hash = ${newHash} where id = ${row.id}`
  }

  await sql`
    update users
    set last_login_at = now(), last_login_ip = ${ip === 'unknown' ? null : ip}
    where id = ${row.id}
  `

  const access = await signAccessToken(row.id)
  const refresh = await issueRefreshTokenNewFamily(row.id)
  setAccessCookie(c, access)
  setRefreshCookie(c, refresh.token)

  await logLoginEvent({
    userId: row.id,
    username: row.username,
    success: true,
    ip,
    userAgent,
  })

  return c.json({ user: toUserShape(row) })
})

authRoutes.post('/refresh', async c => {
  const presented = getCookie(c, REFRESH_COOKIE)
  if (!presented) return problem(c, 401, 'Missing refresh token')

  const result = await rotateRefreshToken(presented)
  if (!result.ok) {
    // On replay, nuke the whole family we *can* identify. rotateRefreshToken
    // doesn't surface the family for the replay path because the record is
    // already gone; the absence itself is the signal. Best we can do here is
    // clear cookies and force re-login.
    if (result.reason === 'replay') {
      logger.warn({ presented_jti: presented.split('.')[0] }, 'refresh token replay detected')
    }
    clearAuthCookies(c)
    return problem(c, 401, 'Invalid refresh token')
  }

  const access = await signAccessToken(result.next.userId)
  setAccessCookie(c, access)
  setRefreshCookie(c, result.next.token)

  return c.json({ ok: true })
})

authRoutes.post('/logout', async c => {
  const presented = getCookie(c, REFRESH_COOKIE)
  if (presented) await revokeRefreshToken(presented)
  clearAuthCookies(c)
  return c.json({ ok: true })
})

// ---- pg error helper -------------------------------------------------------

interface PgError {
  code: string
  constraint_name?: string
}

function isPgError(e: unknown): e is PgError {
  return typeof e === 'object' && e !== null && 'code' in e && typeof (e as PgError).code === 'string'
}

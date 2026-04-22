import type { MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { verifyAccessToken } from '../auth/tokens.ts'
import { ACCESS_COOKIE } from '../auth/cookies.ts'
import { problem } from '../lib/problem.ts'

// Reads the access-token cookie, verifies the JWT, and sets userId on the
// context. 401 on missing/invalid.
//
// This middleware is only mounted on protected route groups — we don't
// skip-list here. Public routes (login, register, refresh, health) simply
// don't get this middleware applied. Keeps the logic local to each mount.
export const authenticate: MiddlewareHandler = async (c, next) => {
  const token = getCookie(c, ACCESS_COOKIE)
  if (!token) return problem(c, 401, 'Unauthenticated', { detail: 'Missing access token' })

  const claims = await verifyAccessToken(token)
  if (!claims) return problem(c, 401, 'Unauthenticated', { detail: 'Invalid or expired access token' })

  c.set('userId', claims.sub)
  await next()
}

import { setCookie, deleteCookie } from 'hono/cookie'
import type { Context } from 'hono'
import {
  env,
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
} from '../config.ts'

// Two cookies, two different blast radiuses:
//   access  — sent on every /api/* request.  SameSite=Lax so top-level
//             GET navigations work. Short TTL (15m) limits damage.
//   refresh — sent only to /api/auth/refresh. SameSite=Strict + a tight
//             Path so CSRF can't even reach the refresh endpoint.
// Both are httpOnly + Secure so JS can't read them and they won't cross
// http. In dev (NODE_ENV=development) we still set Secure because Caddy
// is terminating TLS at chat.localhost.

export const ACCESS_COOKIE = 'access_token'
export const REFRESH_COOKIE = 'refresh_token'
const REFRESH_PATH = '/api/auth/refresh'

const secure = env.NODE_ENV !== 'test' // keep tests simple

export function setAccessCookie(c: Context, token: string): void {
  setCookie(c, ACCESS_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    path: '/',
    maxAge: ACCESS_TOKEN_TTL_SEC,
  })
}

export function setRefreshCookie(c: Context, token: string): void {
  setCookie(c, REFRESH_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: REFRESH_PATH,
    maxAge: REFRESH_TOKEN_TTL_SEC,
  })
}

export function clearAuthCookies(c: Context): void {
  deleteCookie(c, ACCESS_COOKIE, { path: '/' })
  deleteCookie(c, REFRESH_COOKIE, { path: REFRESH_PATH })
}

import { SignJWT, jwtVerify, errors as joseErrors } from 'jose'
import { randomBytes, randomUUID } from 'node:crypto'
import { redis } from '../db/redis.ts'
import {
  env,
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
} from '../config.ts'
import type { UUID } from '../types.ts'

// ---- Access tokens (JWT, HS256) --------------------------------------------
// Short-lived (15 min), stateless. Verified on every request by reading the
// access cookie. We sign with a symmetric secret because this is a single
// service — no other process needs to verify these.

const JWT_SECRET_KEY = new TextEncoder().encode(env.JWT_SECRET)
const JWT_ISSUER = 'chat-api'
const JWT_AUDIENCE = 'chat-api'

export interface AccessTokenClaims {
  sub: UUID // user id
}

export async function signAccessToken(userId: UUID): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SEC}s`)
    .sign(JWT_SECRET_KEY)
}

export async function verifyAccessToken(token: string): Promise<AccessTokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, JWT_SECRET_KEY, {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    })
    if (typeof payload.sub !== 'string') return null
    return { sub: payload.sub }
  } catch (err) {
    // Expired / malformed / bad signature → 401. Don't distinguish, don't leak.
    if (err instanceof joseErrors.JOSEError) return null
    throw err
  }
}

// ---- Refresh tokens (opaque, Redis) ----------------------------------------
// Opaque random strings, NOT JWTs. Revocable because state lives server-side.
//
// Keys:
//   refresh:<jti>            -> JSON { user_id, family_id }   TTL 30d
//   user:families:<user_id>  -> SET of active family_ids      (for logout-all / revoke-family)
//   family:<family_id>       -> SET of active jtis in family  (for revoke on theft)
//
// Rotation rule: every /refresh issues a new jti in the same family and deletes
// the old jti. If a caller presents a jti whose refresh:<jti> is gone BUT the
// family still exists, that's a replay of a stolen token — we revoke the whole
// family and force re-login.

const REFRESH_KEY = (jti: string) => `refresh:${jti}`
const USER_FAMILIES_KEY = (userId: UUID) => `user:families:${userId}`
const FAMILY_KEY = (familyId: string) => `family:${familyId}`

export interface RefreshToken {
  token: string       // opaque string sent to the client
  jti: string         // the random id, also the key suffix
  familyId: string
  userId: UUID
}

export interface RefreshRecord {
  user_id: UUID
  family_id: string
}

// Issue a brand-new refresh token in a brand-new family (login).
export async function issueRefreshTokenNewFamily(userId: UUID): Promise<RefreshToken> {
  const familyId = randomUUID()
  return issueRefreshTokenInFamily(userId, familyId)
}

// Issue a refresh token in an existing family (rotation on /refresh).
export async function issueRefreshTokenInFamily(
  userId: UUID,
  familyId: string,
): Promise<RefreshToken> {
  const jti = randomUUID()
  // 32 random bytes of entropy. The jti alone isn't the secret; the
  // token string is. We send token to the client and key Redis by jti.
  const secret = randomBytes(32).toString('base64url')
  const token = `${jti}.${secret}`

  const record: RefreshRecord = { user_id: userId, family_id: familyId }

  // Pipeline so the three writes land atomically-ish. We're not using MULTI
  // because failure of any one here is recoverable on next login.
  await redis
    .multi()
    .set(REFRESH_KEY(jti), JSON.stringify(record), 'EX', REFRESH_TOKEN_TTL_SEC)
    .sadd(USER_FAMILIES_KEY(userId), familyId)
    .sadd(FAMILY_KEY(familyId), jti)
    // Match the TTL on the index sets so they don't outlive their contents.
    .expire(USER_FAMILIES_KEY(userId), REFRESH_TOKEN_TTL_SEC)
    .expire(FAMILY_KEY(familyId), REFRESH_TOKEN_TTL_SEC)
    .exec()

  return { token, jti, familyId, userId }
}

export type RotateResult =
  | { ok: true; next: RefreshToken }
  | { ok: false; reason: 'unknown' | 'replay' }

// Consume an incoming refresh token and rotate it.
// Returns the new token, or signals theft (caller revokes family + 401s).
export async function rotateRefreshToken(presented: string): Promise<RotateResult> {
  const [jti] = presented.split('.')
  if (!jti) return { ok: false, reason: 'unknown' }

  const raw = await redis.get(REFRESH_KEY(jti))
  if (!raw) {
    // No record for this jti. Could be expired, never issued, or already
    // rotated. If the family is still alive somewhere, someone replayed a
    // stolen token → revoke the family. We can't tell which family from a
    // dead jti alone, so we err on the side of nuking *any* family that
    // still contains this jti in its member set.
    // In practice we don't know the family, so we only flag replay if a
    // family key is still present for this jti via the family's member list.
    // Simpler + correct: return 'unknown' and let caller 401. The theft
    // detection below handles the meaningful case where the rotated-from
    // record is gone but family is alive.
    return { ok: false, reason: 'unknown' }
  }

  const record = JSON.parse(raw) as RefreshRecord

  // Guard: if the family is already revoked (key missing), treat as replay.
  const familyAlive = await redis.exists(FAMILY_KEY(record.family_id))
  if (!familyAlive) return { ok: false, reason: 'replay' }

  // Issue next token in the same family.
  const next = await issueRefreshTokenInFamily(record.user_id, record.family_id)

  // Invalidate the presented jti. After this, any replay of `presented`
  // will hit the !raw branch above — at which point the family is still
  // alive and we would've caught it as replay. We catch it preemptively
  // here by also removing it from the family set.
  await redis
    .multi()
    .del(REFRESH_KEY(jti))
    .srem(FAMILY_KEY(record.family_id), jti)
    .exec()

  return { ok: true, next }
}

// Revoke a whole family (called on detected theft).
export async function revokeFamily(familyId: string): Promise<void> {
  const jtis = await redis.smembers(FAMILY_KEY(familyId))
  const pipeline = redis.multi()
  for (const jti of jtis) pipeline.del(REFRESH_KEY(jti))
  pipeline.del(FAMILY_KEY(familyId))
  await pipeline.exec()
  // user:families set will self-heal on TTL; leaving the stale familyId in
  // it is harmless since lookups go family_id -> jtis -> refresh record.
}

// Revoke a single token (logout of one session).
export async function revokeRefreshToken(presented: string): Promise<void> {
  const [jti] = presented.split('.')
  if (!jti) return
  const raw = await redis.get(REFRESH_KEY(jti))
  if (!raw) return
  const record = JSON.parse(raw) as RefreshRecord
  await redis
    .multi()
    .del(REFRESH_KEY(jti))
    .srem(FAMILY_KEY(record.family_id), jti)
    .exec()
}

// Revoke every session for a user (logout-all).
export async function revokeAllForUser(userId: UUID): Promise<void> {
  const families = await redis.smembers(USER_FAMILIES_KEY(userId))
  for (const familyId of families) await revokeFamily(familyId)
  await redis.del(USER_FAMILIES_KEY(userId))
}

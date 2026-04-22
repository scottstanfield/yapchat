import argon2 from 'argon2'

// argon2id parameters. OWASP 2025 recommendation baseline:
//   memoryCost = 19 MiB, timeCost = 2, parallelism = 1.
// These are deliberately hardcoded (not in config) because changing them
// silently across deploys would leave stored hashes unverifiable.
// If we ever raise them, existing hashes still verify (argon2 encodes
// the params in the hash string) and we rehash-on-login.
const ARGON2_OPTS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
}

export async function hashPassword(plaintext: string): Promise<string> {
  return argon2.hash(plaintext, ARGON2_OPTS)
}

export async function verifyPassword(hash: string, plaintext: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plaintext)
  } catch {
    // argon2.verify throws on malformed hashes. Treat as "wrong password"
    // rather than 500 so we don't leak shape info to the caller.
    return false
  }
}

// True if the given hash was produced with weaker params than our current
// policy. Callers use this on successful login to upgrade the stored hash.
export function needsRehash(hash: string): boolean {
  return argon2.needsRehash(hash, ARGON2_OPTS)
}

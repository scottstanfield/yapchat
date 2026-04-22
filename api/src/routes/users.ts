import { Hono } from 'hono'
import { authenticate } from '../middleware/authenticate.ts'
import { sql } from '../db/index.ts'
import { problem } from '../lib/problem.ts'
import type { User, UUID } from '../types.ts'

export const usersRoutes = new Hono()

// Every /api/users/* route requires authentication.
usersRoutes.use('*', authenticate)

usersRoutes.get('/me', async c => {
  const userId = c.get('userId')
  const [row] = await sql<Array<{
    id: UUID
    username: string
    email: string
    created_at: Date
    last_login_at: Date | null
  }>>`
    select id, username, email, created_at, last_login_at
    from users
    where id = ${userId}
    limit 1
  `
  // User was deleted between JWT issue and now — rare but possible.
  if (!row) return problem(c, 404, 'User not found')

  const user: User = {
    id: row.id,
    username: row.username,
    email: row.email,
    created_at: new Date(row.created_at).toISOString(),
    last_login_at: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
  }
  return c.json({ user })
})

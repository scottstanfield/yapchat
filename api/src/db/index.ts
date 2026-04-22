import postgres from 'postgres'
import { env } from '../config.ts'

// Tagged-template SQL client. Interpolations are auto-parameterized:
//   sql`select * from users where id = ${userId}`
// is safe from injection. Use sql(array) for lists and sql(obj) for inserts.
export const sql = postgres(env.DATABASE_URL, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
  // Map snake_case db columns <-> camelCase JS? Not doing it - keep 1:1 so
  // grepping across SQL and TS finds the same names.
})

// Graceful shutdown so in-flight queries drain.
export async function closeDb() {
  await sql.end({ timeout: 5 })
}

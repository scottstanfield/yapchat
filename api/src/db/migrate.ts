// Simple migration runner. No framework - reads migrations/*.sql in order,
// tracks applied ones in a table, runs each unseen one in a transaction.
import { readdir, readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql, closeDb } from './index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = join(here, '..', '..', '..', 'migrations')

async function main() {
  await sql`
    create table if not exists _migrations (
      filename    text primary key,
      applied_at  timestamptz not null default now()
    )
  `

  const files = (await readdir(MIGRATIONS_DIR))
    .filter(f => f.endsWith('.sql'))
    .sort()

  const applied = new Set(
    (await sql<{ filename: string }[]>`select filename from _migrations`)
      .map(r => r.filename)
  )

  let ran = 0
  for (const file of files) {
    if (applied.has(file)) continue
    const body = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
    console.log(`-> applying ${file}`)
    await sql.begin(async (tx) => {
      await tx.unsafe(body)
      await tx`insert into _migrations (filename) values (${file})`
    })
    ran++
  }

  console.log(ran === 0 ? 'no pending migrations' : `applied ${ran} migration(s)`)
  await closeDb()
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

// RFC 9457 "Problem Details for HTTP APIs".
// { type, title, status, detail, instance, ...extensions }
// We use `about:blank` as type for generic errors; upgrade to a real URL
// when we document a specific error class.
export interface Problem {
  type?: string
  title: string
  status: number
  detail?: string
  instance?: string
  [ext: string]: unknown
}

export function problem(c: Context, status: ContentfulStatusCode, title: string, opts: Partial<Problem> = {}) {
  const body: Problem = {
    type: opts.type ?? 'about:blank',
    title,
    status,
    ...opts,
  }
  c.header('Content-Type', 'application/problem+json')
  return c.body(JSON.stringify(body), status)
}

// Domain types - hand-written, 1:1 with SQL columns.
// Keeping these by hand (vs. ORM-generated) is deliberate: it forces you
// to think about the shape on the wire and keeps the type surface tiny.

export type UUID = string

export interface User {
  id: UUID
  username: string
  email: string
  created_at: string
  last_login_at: string | null
}

export interface Chat {
  id: UUID
  type: 'direct' | 'group'
  name: string | null
  created_by: UUID
  created_at: string
  last_message_at: string | null
}

export interface Message {
  id: UUID
  chat_id: UUID
  sender_id: UUID
  body: string
  created_at: string
  edited_at: string | null
  deleted_at: string | null
}

// Hono's context variable map. Middleware populates these; handlers read them.
declare module 'hono' {
  interface ContextVariableMap {
    userId: UUID
    requestId: string
    ip: string
    userAgent: string
  }
}

-- 001_init.sql
-- IAAA layout:
--   Identification:  users.username / users.email
--   Authentication:  users.password_hash (argon2id), login_events
--   Authorization:   chat_members (membership = the auth boundary)
--   Accountability:  audit_log, soft deletes, edited_at

create extension if not exists "pgcrypto";  -- gen_random_uuid
create extension if not exists "citext";    -- case-insensitive usernames/emails

-- ---------- Identity ----------
create table users (
  id              uuid primary key default gen_random_uuid(),
  username        citext not null unique,
  email           citext not null unique,
  password_hash   text not null,
  created_at      timestamptz not null default now(),
  last_login_at   timestamptz,
  last_login_ip   inet
);

create table login_events (
  id          bigserial primary key,
  user_id     uuid references users(id) on delete set null,
  username    citext not null,       -- captured even on failure (unknown user)
  success     boolean not null,
  ip          inet,
  user_agent  text,
  at          timestamptz not null default now()
);
create index on login_events (user_id, at desc);
create index on login_events (username, at desc);

-- ---------- Chats + membership ----------
create table chats (
  id                uuid primary key default gen_random_uuid(),
  type              text not null check (type in ('direct', 'group')),
  name              text,                          -- null for direct
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  last_message_at   timestamptz
);

create table chat_members (
  chat_id     uuid not null references chats(id) on delete cascade,
  user_id     uuid not null references users(id) on delete cascade,
  joined_at   timestamptz not null default now(),
  role        text not null default 'member' check (role in ('owner', 'member')),
  primary key (chat_id, user_id)
);
-- Hot path: "what chats does this user belong to?" and "is this user in this chat?"
create index on chat_members (user_id, chat_id);

-- For direct chats, a dedicated pair table gives us both dedup AND fast lookup
-- "is there a direct chat between user A and user B?". We canonicalize the pair
-- by always storing the smaller uuid as user_a.
create table direct_chat_pairs (
  user_a    uuid not null,
  user_b    uuid not null,
  chat_id   uuid not null references chats(id) on delete cascade,
  primary key (user_a, user_b),
  check (user_a < user_b)   -- canonical ordering
);

-- ---------- Messages ----------
create table messages (
  id                uuid primary key default gen_random_uuid(),
  chat_id           uuid not null references chats(id) on delete cascade,
  sender_id         uuid not null references users(id),
  body              text not null,
  created_at        timestamptz not null default now(),
  edited_at         timestamptz,
  deleted_at        timestamptz,
  idempotency_key   text
);
-- Pagination: "messages in chat X before cursor Y"
create index on messages (chat_id, created_at desc, id desc);
-- Idempotency: a given sender cannot reuse a key
create unique index on messages (sender_id, idempotency_key)
  where idempotency_key is not null;

-- ---------- Read state ----------
create table read_cursors (
  chat_id          uuid not null references chats(id) on delete cascade,
  user_id          uuid not null references users(id) on delete cascade,
  last_read_msg    uuid references messages(id) on delete set null,
  updated_at       timestamptz not null default now(),
  primary key (chat_id, user_id)
);

-- ---------- Accountability ----------
create table audit_log (
  id              bigserial primary key,
  actor_id        uuid references users(id) on delete set null,
  action          text not null,                  -- e.g. 'message.edit', 'chat.member.add'
  resource_type   text not null,
  resource_id     uuid,
  previous_value  jsonb,
  new_value       jsonb,
  ip              inet,
  user_agent      text,
  trace_id        text,                           -- join with OTel traces
  at              timestamptz not null default now()
);
create index on audit_log (actor_id, at desc);
create index on audit_log (resource_type, resource_id, at desc);

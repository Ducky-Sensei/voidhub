-- Void hub: initial schema.
-- Design: every incoming event is kept raw in `events` forever (unless a viewer asks for deletion),
-- so statistics invented later can be computed over the full history. The other tables are
-- convenient, query-friendly projections of those events.

create extension if not exists pg_trgm;

-- Streams (one row per broadcast), filled once Twitch is connected.
create table streams (
  id               bigserial primary key,
  twitch_stream_id text unique,
  started_at       timestamptz not null,
  ended_at         timestamptz,
  title            text,
  category         text
);

-- Raw event log: Twitch, OBS, hub commands, later screen-reading detections.
create table events (
  id          bigserial primary key,
  ts          timestamptz not null default now(),
  source      text not null,                 -- twitch | obs | hub | vision
  type        text not null,                 -- e.g. channel.chat.message, command
  stream_id   bigint references streams(id),
  user_ids    text[] not null default '{}',  -- every *_user_id found in the payload (for deletion)
  user_logins text[] not null default '{}',  -- every *_user_login found in the payload, lowercased
  payload     jsonb not null
);
create index events_ts on events (ts);
create index events_type_ts on events (type, ts);
create index events_user_ids on events using gin (user_ids);
create index events_user_logins on events using gin (user_logins);

-- One row per known viewer.
create table viewers (
  user_id       text primary key,
  login         text not null,
  display_name  text,
  first_seen    timestamptz not null default now(),
  last_seen     timestamptz not null default now(),
  message_count integer not null default 0,
  profile       jsonb not null default '{}'   -- ranks, unlocked hats, badges etc. later
);
create index viewers_login on viewers (lower(login));
create index viewers_login_trgm on viewers using gin (login gin_trgm_ops);

-- Chat messages with full-text search.
create table messages (
  id        text primary key,                 -- Twitch message id
  ts        timestamptz not null,
  stream_id bigint references streams(id),
  user_id   text not null,
  login     text not null,
  text      text not null,
  deleted   boolean not null default false,   -- deleted by a moderator on Twitch
  search    tsvector generated always as (to_tsvector('simple', text)) stored
);
create index messages_search on messages using gin (search);
create index messages_user_ts on messages (user_id, ts);
create index messages_ts on messages (ts);

-- Viewer count over time (polled once a minute while live).
create table viewer_count_samples (
  ts        timestamptz primary key,
  stream_id bigint references streams(id),
  viewers   integer not null
);

-- Who was in chat at each sample (logged-in viewers with chat open, lurkers included).
create table presence_samples (
  ts        timestamptz not null,
  stream_id bigint references streams(id),
  user_id   text not null,
  primary key (ts, user_id)
);
create index presence_user on presence_samples (user_id, ts);

-- Void's persistent look (hat, ring, ...). Single row.
create table avatar_state (
  id         integer primary key default 1 check (id = 1),
  state      jsonb not null,
  updated_at timestamptz not null default now()
);

-- Viewers who asked not to be recorded. Only hashes are stored.
create table opt_outs (
  key_hash   text primary key,                -- sha256 of "id:<user_id>" or "login:<login>"
  created_at timestamptz not null default now()
);

-- Proof of deletions, without keeping who it was.
create table deletion_log (
  id           bigserial primary key,
  ts           timestamptz not null default now(),
  subject_hash text not null,
  rows_deleted jsonb not null,
  opted_out    boolean not null,
  requested_by text not null
);

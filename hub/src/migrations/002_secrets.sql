-- Credentials the hub needs at runtime (Twitch app id/secret, OAuth tokens).
-- Local-only database; never exposed outside this PC.
create table secrets (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

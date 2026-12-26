-- Adjustable hub settings (sounds, cooldowns, hat timer), edited from the Setup page.
create table settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

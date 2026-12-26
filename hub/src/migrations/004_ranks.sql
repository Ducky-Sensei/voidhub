-- Void ranks: viewers earn "mass" (watch time, chat, follows, subs, bits, raids, redeems).
-- The ledger keeps every award, so mass can be audited, recalculated or charted later.
alter table viewers add column mass bigint not null default 0;
alter table viewers add column watch_minutes integer not null default 0;
create index viewers_mass on viewers (mass desc);

create table mass_ledger (
  id        bigserial primary key,
  ts        timestamptz not null default now(),
  user_id   text not null,
  amount    integer not null,
  reason    text not null,            -- watch | chat | follow | sub | gift | bits | raid | redeem | manual
  stream_id bigint references streams(id)
);
create index mass_ledger_user on mass_ledger (user_id, ts);

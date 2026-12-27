-- Which Discord member is which Twitch viewer. Only made when the viewer connects the two (code from Discord, typed in Twitch chat).
create table discord_links (
  discord_id   text primary key,
  discord_name text not null,
  twitch_id    text not null unique,
  linked_at    timestamptz not null default now(),
  sub_tier     text                      -- last sub tier the bot gave a role for ('1000', '2000', '3000'), null = none
);

-- How many records there are, to prove that the move lost nothing.
select 'chat messages: ' || count(*) from messages union all
select 'events: ' || count(*) from events union all
select 'viewers: ' || count(*) from viewers union all
select 'rank points entries: ' || count(*) from mass_ledger union all
select 'rank points total: ' || coalesce(sum(mass), 0) from viewers union all
select 'streams: ' || count(*) from streams union all
select 'viewer samples: ' || count(*) from presence_samples union all
select 'settings: ' || count(*) from settings union all
select 'logins and tokens: ' || count(*) from secrets
order by 1;

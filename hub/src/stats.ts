import type { FastifyInstance } from 'fastify';
import { pool } from './db.js';
import { rankFor } from './ranks.js';
import { twitchStatus } from './twitch.js';

/**
 * Statistics for the Stats page and the per-viewer page.
 * Everything is computed from the stored tables on request (no extra bookkeeping):
 * streams, messages, viewer_count_samples, presence_samples, mass_ledger, and hub.highlight events
 * (follows, subs, gifts, bits, raids, tips, rank-ups).
 */
const TZ = 'Europe/Berlin';
const me = () => twitchStatus.userId ?? '';

/** ?days=7|30|90|365, 0 = all time */
function range(q: unknown): { since: Date; days: number } {
  const days = Math.max(0, Math.min(3650, Number(q) || 0));
  return { since: days ? new Date(Date.now() - days * 86_400_000) : new Date(0), days };
}

const num = (v: unknown) => Number(v ?? 0);

export function registerStats(app: FastifyInstance): void {
  app.get('/api/stats/overview', async req => {
    const { since, days } = range((req.query as any).days ?? 30);
    const notMe = me();

    const [totals, samples, kinds, streams, topChat, topMass] = await Promise.all([
      pool.query(`
        select (select count(*) from messages where ts >= $1) as messages,
               (select count(distinct user_id) from messages where ts >= $1 and user_id <> $2) as chatters,
               (select count(*) from viewers where first_seen >= $1 and user_id <> $2) as new_viewers,
               (select count(*) from viewers where user_id <> $2) as all_viewers,
               (select count(*) from streams where started_at >= $1) as streams,
               (select coalesce(sum(extract(epoch from coalesce(ended_at, now()) - started_at)), 0) / 3600 from streams where started_at >= $1) as hours`,
        [since, notMe]),
      pool.query(`select max(viewers) as peak, avg(viewers) as avg from viewer_count_samples where ts >= $1`, [since]),
      pool.query(`
        select payload->>'kind' as kind, count(*) as n, coalesce(sum((payload->>'amount')::numeric), 0) as amount
        from events where source = 'hub' and type = 'highlight' and ts >= $1 group by 1`, [since]),
      pool.query(`
        select s.id, s.started_at, s.ended_at, s.title, s.category,
          (select max(viewers) from viewer_count_samples c where c.stream_id = s.id) as peak,
          (select round(avg(viewers)) from viewer_count_samples c where c.stream_id = s.id) as avg,
          (select count(*) from messages m where m.stream_id = s.id) as messages,
          (select count(distinct user_id) from messages m where m.stream_id = s.id and m.user_id <> $2) as chatters,
          (select count(distinct user_id) from presence_samples p where p.stream_id = s.id) as present,
          (select count(*) from events e where e.source = 'hub' and e.type = 'highlight' and e.payload->>'kind' = 'follow'
             and e.ts between s.started_at and coalesce(s.ended_at, now())) as follows
        from streams s where s.started_at >= $1 order by s.started_at desc limit 100`, [since, notMe]),
      pool.query(`
        select v.login, v.display_name, v.mass, count(*) as n from messages m join viewers v on v.user_id = m.user_id
        where m.ts >= $1 and m.user_id <> $2 group by v.user_id order by n desc limit 15`, [since, notMe]),
      pool.query(`
        select v.login, v.display_name, v.mass, sum(l.amount) as n from mass_ledger l join viewers v on v.user_id = l.user_id
        where l.ts >= $1 group by v.user_id order by n desc limit 15`, [since]),
    ]);

    // activity over time: per day (up to 90 days) or per week
    const first = await pool.query<{ ts: Date | null }>(`select least((select min(ts) from messages), (select min(started_at) from streams)) as ts`);
    const start = days ? since : (first.rows[0].ts ?? new Date(Date.now() - 30 * 86_400_000));
    const spanDays = (Date.now() - start.getTime()) / 86_400_000;
    const bucket = spanDays > 92 ? 'week' : 'day';
    const series = await pool.query(`
      with b as (select generate_series(date_trunc('${bucket}', $1::timestamptz at time zone '${TZ}'),
                                         date_trunc('${bucket}', now() at time zone '${TZ}'), interval '1 ${bucket}') as t)
      select to_char(b.t, 'YYYY-MM-DD') as t,
        (select count(*) from messages m where date_trunc('${bucket}', m.ts at time zone '${TZ}') = b.t) as messages,
        (select count(distinct user_id) from messages m where date_trunc('${bucket}', m.ts at time zone '${TZ}') = b.t and m.user_id <> $2) as chatters,
        (select count(*) from events e where e.source = 'hub' and e.type = 'highlight' and e.payload->>'kind' = 'follow'
           and date_trunc('${bucket}', e.ts at time zone '${TZ}') = b.t) as follows,
        (select max(viewers) from viewer_count_samples c where date_trunc('${bucket}', c.ts at time zone '${TZ}') = b.t) as peak
      from b order by b.t`, [start, notMe]);

    const t = totals.rows[0];
    const viewer = (r: any) => ({ login: r.login, display_name: r.display_name, tier: rankFor(num(r.mass)).tier, n: num(r.n) });
    return {
      days, bucket,
      totals: {
        messages: num(t.messages), chatters: num(t.chatters), newViewers: num(t.new_viewers), allViewers: num(t.all_viewers),
        streams: num(t.streams), hours: Math.round(num(t.hours) * 10) / 10,
        peakViewers: samples.rows[0].peak == null ? null : num(samples.rows[0].peak),
        avgViewers: samples.rows[0].avg == null ? null : Math.round(num(samples.rows[0].avg)),
      },
      highlights: Object.fromEntries(kinds.rows.map(k => [k.kind, { n: num(k.n), amount: num(k.amount) }])),
      series: series.rows.map(r => ({ t: r.t, messages: num(r.messages), chatters: num(r.chatters), follows: num(r.follows), peak: r.peak == null ? null : num(r.peak) })),
      streams: streams.rows.map(s => ({ ...s, id: num(s.id), peak: s.peak == null ? null : num(s.peak), avg: s.avg == null ? null : num(s.avg),
        messages: num(s.messages), chatters: num(s.chatters), present: num(s.present), follows: num(s.follows) })),
      topChatters: topChat.rows.map(viewer),
      topMass: topMass.rows.map(viewer),
    };
  });

  // one viewer: profile, rank, how they earned mass, streams watched, highlights, chat stats
  app.get('/api/stats/viewer/:login', async (req, reply) => {
    const login = String((req.params as any).login).toLowerCase();
    const r = await pool.query('select * from viewers where lower(login) = $1', [login]);
    const v = r.rows[0];
    if (!v) return reply.code(404).send({ error: 'viewer not found' });
    const id = v.user_id;
    const [reasons, massDaily, streams, events, chat] = await Promise.all([
      pool.query(`select reason, sum(amount) as n from mass_ledger where user_id = $1 group by reason order by n desc`, [id]),
      pool.query(`
        with d as (select date_trunc('day', ts at time zone '${TZ}') as t, sum(amount) as n from mass_ledger where user_id = $1 group by 1)
        select to_char(t, 'YYYY-MM-DD') as t, n, sum(n) over (order by t) as total from d order by t`, [id]),
      pool.query(`
        with w as (select stream_id, count(*) as minutes from presence_samples where user_id = $1 and stream_id is not null group by 1),
             c as (select stream_id, count(*) as messages from messages where user_id = $1 and stream_id is not null group by 1)
        select s.id, s.started_at, s.title, s.category, coalesce(w.minutes, 0) as minutes, coalesce(c.messages, 0) as messages
        from streams s left join w on w.stream_id = s.id left join c on c.stream_id = s.id
        where w.stream_id is not null or c.stream_id is not null order by s.started_at desc limit 100`, [id]),
      pool.query(`
        select id, ts, source, type, payload from events
        where (user_ids @> array[$1]::text[] or user_logins @> array[$2]::text[])
          and ((source = 'hub' and type in ('highlight', 'rank_up', 'command')) or (source = 'streamelements'))
        order by id desc limit 150`, [id, v.login.toLowerCase()]),
      pool.query(`select count(*) as n, min(ts) as first, max(ts) as last, count(*) filter (where deleted) as deleted from messages where user_id = $1`, [id]),
    ]);
    const mass = num(v.mass), rank = rankFor(mass);
    return {
      viewer: { user_id: id, login: v.login, display_name: v.display_name, first_seen: v.first_seen, last_seen: v.last_seen,
        watch_minutes: v.watch_minutes, message_count: v.message_count, isBroadcaster: id === me() },
      rank: { ...rank, tier: id === me() ? null : rank.tier },
      massByReason: reasons.rows.map(x => ({ reason: x.reason, n: num(x.n) })),
      massDaily: massDaily.rows.map(x => ({ t: x.t, n: num(x.n), total: num(x.total) })),
      streams: streams.rows.map(s => ({ ...s, id: num(s.id), minutes: num(s.minutes), messages: num(s.messages) })),
      events: events.rows.map(e => ({ ...e, id: num(e.id) })),
      chat: { stored: num(chat.rows[0].n), deleted: num(chat.rows[0].deleted), first: chat.rows[0].first, last: chat.rows[0].last },
    };
  });

  // one viewer's chat history, newest first; ?before=<iso ts> for paging, ?q= full-text search
  app.get('/api/stats/viewer/:login/messages', async (req, reply) => {
    const login = String((req.params as any).login).toLowerCase();
    const q = req.query as Record<string, string | undefined>;
    const v = await pool.query<{ user_id: string }>('select user_id from viewers where lower(login) = $1', [login]);
    if (!v.rows[0]) return reply.code(404).send({ error: 'viewer not found' });
    const params: unknown[] = [v.rows[0].user_id];
    let where = 'm.user_id = $1';
    if (q.before) { params.push(new Date(q.before)); where += ` and m.ts < $${params.length}`; }
    if (q.q?.trim()) { params.push(q.q.trim()); where += ` and m.search @@ websearch_to_tsquery('simple', $${params.length})`; }
    const r = await pool.query(`
      select m.id, m.ts, m.text, m.deleted, m.stream_id, s.title as stream_title from messages m
      left join streams s on s.id = m.stream_id where ${where} order by m.ts desc limit 100`, params);
    return r.rows.map(m => ({ ...m, stream_id: m.stream_id == null ? null : num(m.stream_id) }));
  });

  // all chat, full-text search across every viewer (?q=), newest first
  app.get('/api/stats/search', async req => {
    const q = String((req.query as any).q ?? '').trim();
    if (!q) return [];
    const r = await pool.query(`
      select m.id, m.ts, m.login, v.display_name, m.text, m.deleted, coalesce(v.mass, 0) as mass, m.user_id
      from messages m left join viewers v on v.user_id = m.user_id
      where m.search @@ websearch_to_tsquery('simple', $1) or m.text ilike $2
      order by m.ts desc limit 200`, [q, `%${q.replace(/[%_\\]/g, '\\$&')}%`]);
    return r.rows.map(({ mass, user_id, ...m }) => ({ ...m, tier: user_id === me() ? null : rankFor(num(mass)).tier }));
  });
}

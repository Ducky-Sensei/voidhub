import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActionRowBuilder, AttachmentBuilder, AutoModerationActionType, AutoModerationRuleEventType, AutoModerationRuleKeywordPresetType, AutoModerationRuleTriggerType,
  ButtonBuilder, ButtonStyle, ChannelType, Client, EmbedBuilder, Events, GatewayIntentBits, GuildVerificationLevel, MessageFlags, Partials, PermissionFlagsBits as P,
  PermissionsBitField, type ButtonInteraction, type CategoryChannel, type ForumChannel, type Guild, type GuildBasedChannel, type GuildMember, type Interaction, type Message, type NewsChannel,
  type OverwriteResolvable, type PartialGuildMember, type PartialMessage, type Role, type TextChannel,
} from 'discord.js';
import { getBotConfig, saveBotConfig, type Level } from './botconfig.js';
import { answer, commandNames, render, uptime } from './botengine.js';
import { BOT_PERMISSIONS, EVERYONE, FORUM_TAGS, LAYOUT, ROLES, RULES, type Access, type ChannelDef, type ChannelKey, type RankKey, type RoleKey, type SubKey } from './discordlayout.js';
import { deleteSecret, getSecret, getState, setSecret, setState } from './secrets.js';
import { onHighlight } from './highlights.js';
import { allLinks, CODE_MINUTES, linkOf, linkOfLogin, newCode, onUnlinked, saveSubTier, unlink, type Link } from './links.js';
import { onMassChanged, rankFor } from './ranks.js';
import { RANK_NAMES } from './settings.js';
import { subTiers, twitchStatus, type StreamInfo } from './twitch.js';
import { shorten, youtubeStatus, type Video } from './youtube.js';

/** The Discord bot: builds the server once, then runs role buttons, go-live posts, welcome, commands and the mod log. */
const ORANGE = 0xff8a3d;
const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/discord');

export const discordStatus = {
  configured: false, connected: false, botName: null as string | null, inviteUrl: null as string | null, error: null as string | null,
  guilds: [] as { id: string; name: string }[], guild: null as null | { id: string; name: string; members: number; community: boolean; missing: string[] },
  built: false, building: false,
  /** connected Twitch viewers, and whether the rank roles exist yet */
  linked: 0, ranksReady: false, rankError: null as string | null,
};
type Saved = { guildId: string; roles: Partial<Record<RoleKey, string>>; categories: Record<string, string>; channels: Partial<Record<ChannelKey, string>>;
  posts: Partial<Record<'welcome' | 'rules' | 'roles' | 'ranks' | 'ask', string>>; done?: boolean; live?: { stream: string; message: string | null; startedAt: string; ended?: boolean } };
let saved: Saved | null = null;
let client: Client | null = null;
let notify: () => void = () => {};
let log: (m: string) => void = () => {};
const save = () => setState('discord', saved);

export async function startDiscord(onChange: () => void, logger: (m: string) => void): Promise<void> {
  notify = onChange; log = logger;
  saved = await getState<Saved>('discord');
  const t = await getSecret<{ token: string }>('discord');
  discordStatus.configured = !!t;
  startRanks();
  if (t) void connect(t.token);
}

export async function saveDiscordToken(raw: string): Promise<void> {
  const token = raw.trim().replace(/^Bot\s+/i, '');
  if (!/^[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}$/.test(token)) throw new Error('that does not look like a bot token (Developer Portal → Bot → Reset Token)');
  await setSecret('discord', { token });
  discordStatus.configured = true;
  await connect(token);
  if (discordStatus.error) throw new Error(discordStatus.error);
}
export async function disconnectDiscord(): Promise<void> {
  await deleteSecret('discord');
  const c = client; client = null; await c?.destroy();
  Object.assign(discordStatus, { configured: false, connected: false, botName: null, inviteUrl: null, error: null, guilds: [], guild: null, built: false }); notify();
}

let retry: NodeJS.Timeout | null = null;
async function connect(token: string): Promise<void> {
  if (retry) { clearTimeout(retry); retry = null; }
  const old = client; client = null; await old?.destroy();
  const c = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    partials: [Partials.Message, Partials.GuildMember], allowedMentions: { parse: [] },
    ...(process.env.DISCORD_API_URL ? { rest: { api: process.env.DISCORD_API_URL } } : {}),   // only used by tests
  });
  client = c;
  const guard = <A extends unknown[]>(what: string, fn: (...a: A) => Promise<void>) => (...a: A) => { fn(...a).catch(err => log(`Discord ${what} failed: ${(err as Error).message}`)); };
  const ready = new Promise<void>(res => c.once(Events.ClientReady, () => res()));
  c.on(Events.ClientReady, () => { refresh(); void syncAll(); log(`Discord bot connected as ${c.user!.tag}`); });
  for (const ev of [Events.GuildCreate, Events.GuildDelete, Events.GuildUpdate, Events.GuildRoleUpdate] as const) c.on(ev as any, () => refresh());
  c.on(Events.Error, err => log(`Discord error: ${err.message}`));
  c.on(Events.ShardDisconnect, () => { if (c === client) { discordStatus.connected = false; notify(); } });
  c.on(Events.ShardResume, () => refresh());
  c.on(Events.ShardReady, () => refresh());
  c.on(Events.InteractionCreate, guard('button', onButton));
  c.on(Events.MessageCreate, guard('answer', onMessage));
  c.on(Events.MessageDelete, guard('log', onDelete));
  c.on(Events.GuildMemberAdd, guard('welcome', onJoin));
  c.on(Events.GuildMemberRemove, guard('log', onLeave));
  try {
    await c.login(token);
    await Promise.race([ready, new Promise((_, rej) => setTimeout(() => rej(new Error('Discord did not answer in time')), 20_000).unref())]);
    discordStatus.error = null;
  } catch (err) {
    const m = (err as Error).message;
    const permanent = /disallowed intents|invalid token|TokenInvalid|401/i.test(m);
    discordStatus.connected = false;
    discordStatus.error = /disallowed intents/i.test(m) ? 'Switch on "Server Members Intent" and "Message Content Intent" (Developer Portal → Bot), then save the token again.'
      : /invalid token|TokenInvalid|401/i.test(m) ? 'Discord does not accept this token. Reset it in the Developer Portal and paste the new one.' : m;
    log(`Discord login failed: ${m}`);
    if (client === c) { client = null; await c.destroy(); if (!permanent) { retry = setTimeout(() => { void connect(token); }, 30_000); retry.unref(); } }
  }
  notify();
}

/** The server the bot works in: the chosen one, or the only one it is in. */
function guild(): Guild | null {
  const all = client?.guilds.cache; if (!all) return null;
  const id = getBotConfig().discord.guildId;
  return (id && all.get(id)) || (all.size === 1 ? all.first()! : null);
}
function missingPermissions(g: Guild): string[] {
  const me = g.members.me; if (!me) return [];
  return me.permissions.missing(new PermissionsBitField(BOT_PERMISSIONS));
}
export function refresh(): void {
  const c = client; if (!c?.user) return;
  const g = guild(), id = c.application?.id ?? c.user.id;
  Object.assign(discordStatus, {
    connected: c.isReady(), botName: c.user.username,
    inviteUrl: `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot+applications.commands&permissions=${new PermissionsBitField(BOT_PERMISSIONS).bitfield}`,
    guilds: c.guilds.cache.map(x => ({ id: x.id, name: x.name })),
    guild: g ? { id: g.id, name: g.name, members: g.memberCount, community: g.features.includes('COMMUNITY'), missing: missingPermissions(g) } : null,
    built: !!g && saved?.guildId === g.id && !!saved.done,
    ranksReady: !!g && RANK_KEYS.every(k => roleOf(g, k)) && SUB_KEYS.every(k => roleOf(g, k)) && !!saved?.posts.ranks,
  });
  notify();
}

/** A link to the server that never expires, saved as the {discord} link. */
export async function createInvite(): Promise<string> {
  const g = guild();
  if (!g) throw new Error(client?.guilds.cache.size ? 'pick a server first' : 'the Discord bot is not in a server yet');
  await g.channels.fetch();
  const me = g.members.me!, open = [...g.channels.cache.values()].filter((c): c is TextChannel | NewsChannel =>
    (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement) && c.permissionsFor(g.roles.everyone).has(P.ViewChannel) && c.permissionsFor(me).has(P.CreateInstantInvite));
  const channel = (['welcome', 'rules', 'general'] as ChannelKey[]).map(k => open.find(c => c.id === saved?.channels[k])).find(Boolean) ?? open.sort((a, b) => a.rawPosition - b.rawPosition)[0];
  if (!channel) throw new Error('the bot may not create invites in any channel that new members can see');
  const url = `https://discord.gg/${(await channel.createInvite({ maxAge: 0, maxUses: 0, reason: 'Link for !discord' })).code}`;
  await saveBotConfig({ ...getBotConfig(), discordInvite: url });
  return url;
}

// ---------------------------------------------------------------- building the server
const kind = (c: GuildBasedChannel) => c.type === ChannelType.GuildAnnouncement ? ChannelType.GuildText : c.type;   // text and announcement channels are interchangeable

/** Creates whatever is missing. Safe to run again: it only adds, and picks up channels that already have the right name. */
export async function buildServer(): Promise<string[]> {
  const g = guild();
  if (!g) throw new Error(client?.guilds.cache.size ? 'pick a server first' : 'invite the bot to your server first');
  if (discordStatus.building) throw new Error('already building');
  const missing = missingPermissions(g);
  if (missing.length) throw new Error(`the bot is missing permissions (${missing.join(', ')}). Open the invite link again and allow everything on the list`);
  discordStatus.building = true; notify();
  const did: string[] = [];
  try {
    if (saved?.guildId !== g.id) saved = { guildId: g.id, roles: {}, categories: {}, channels: {}, posts: {} };
    const s = saved!;
    await Promise.all([g.roles.fetch(), g.channels.fetch()]);
    const community = g.features.includes('COMMUNITY'), me = g.members.me!, reason = 'Void server setup';

    for (const r of ROLES) {
      const have = (s.roles[r.key] && g.roles.cache.get(s.roles[r.key]!)) || g.roles.cache.find(x => x.name === r.name && !x.managed);
      if (have) { s.roles[r.key] = have.id; continue; }
      const made = await g.roles.create({ name: r.name, colors: { primaryColor: r.color }, hoist: r.hoist, mentionable: r.key === 'squad', permissions: r.permissions, reason });
      s.roles[r.key] = made.id; did.push(`role ${r.name}`); await save();
    }
    const ours = ROLES.map(r => g.roles.cache.get(s.roles[r.key]!)!).filter(r => r && me.roles.highest.comparePositionTo(r) > 0);
    if (did.length) await g.roles.setPositions(ours.map((r, i) => ({ role: r.id, position: ours.length - i })));
    if (!s.done) { await g.roles.everyone.setPermissions(EVERYONE, reason); did.push('member permissions tightened'); }

    // subscriber roles that Discord's own Twitch integration adds later get the same access as Supporter
    const twitchRoles = g.roles.cache.filter(r => r.managed && /^twitch subscriber/i.test(r.name)).map(r => r.id);
    const fans = [s.roles.supporter!, ...twitchRoles];
    const access = (a: Access): OverwriteResolvable[] => {
      const post = [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads], see = [P.ViewChannel, P.Connect];
      const out: OverwriteResolvable[] = [{ id: me.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.Connect] }];
      if (a === 'open') return [];
      if (a === 'read') return [...out, { id: g.roles.everyone.id, deny: post }, { id: s.roles.mod!, allow: post }];
      out.push({ id: g.roles.everyone.id, deny: see });
      if (a === 'subs') for (const id of fans) out.push({ id, allow: see });
      if (a === 'subsRead') for (const id of fans) out.push({ id, allow: see, deny: post });
      out.push(a === 'staffRead' ? { id: s.roles.mod!, allow: see, deny: post } : { id: s.roles.mod!, allow: [...see, ...post] });
      return out;
    };

    for (const cat of LAYOUT) {
      let parent = (s.categories[cat.key] ? g.channels.cache.get(s.categories[cat.key]) : undefined) as CategoryChannel | undefined;
      parent ??= g.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name.toUpperCase() === cat.name) as CategoryChannel | undefined;
      if (!parent) { parent = await g.channels.create({ name: cat.name, type: ChannelType.GuildCategory, permissionOverwrites: access(cat.access), reason }); did.push(`category ${cat.name}`); }
      s.categories[cat.key] = parent.id;
      for (const def of cat.channels) await channel(g, s, parent, def, community, access(def.access), did, reason);
      await save();
    }
    // a second run after connecting Twitch in Discord: open the supporter channels for the synced roles
    for (const id of twitchRoles) for (const key of ['sublounge', 'previews', 'subvoice'] as ChannelKey[]) {
      const ch = g.channels.cache.get(s.channels[key]!);
      if (ch && 'permissionOverwrites' in ch && !ch.permissionOverwrites.cache.has(id)) {
        await ch.permissionOverwrites.create(id, { ViewChannel: true, Connect: true, ...(key === 'previews' ? { SendMessages: false } : {}) }, { reason });
        did.push(`access for ${g.roles.cache.get(id)!.name}`);
      }
    }

    if (!s.done) {
      // our order first, whatever was there before goes below it
      const order = LAYOUT.flatMap((c, i) => [{ channel: s.categories[c.key], position: i }, ...c.channels.map((d, k) => ({ channel: s.channels[d.key]!, position: k }))]);
      const others = g.channels.cache.filter(c => c.type === ChannelType.GuildCategory && !Object.values(s.categories).includes(c.id));
      await g.channels.setPositions([...order, ...[...others.values()].map((c, i) => ({ channel: c.id, position: LAYOUT.length + i }))]);
      await g.edit({
        ...(g.afkChannelId ? {} : { afkChannel: s.channels.afk!, afkTimeout: 900 }), defaultMessageNotifications: 1,
        ...(g.verificationLevel < GuildVerificationLevel.Medium ? { verificationLevel: GuildVerificationLevel.Medium } : {}),
        ...(g.icon ? {} : { icon: path.join(ASSETS, 'server-icon.png') }), reason });
      did.push('server settings');
    }
    await posts(g, s, did);
    await autoMod(g, s, did);
    s.done = true; await save();
    void syncAll();
    return did;
  } finally { discordStatus.building = false; refresh(); }
}

async function channel(g: Guild, s: Saved, parent: CategoryChannel, def: ChannelDef, community: boolean, overwrites: OverwriteResolvable[], did: string[], reason: string): Promise<void> {
  if (s.channels[def.key] && g.channels.cache.has(s.channels[def.key]!)) return;
  // announcement and forum channels only exist in Community servers
  const type = !community && (def.type === ChannelType.GuildForum || def.type === ChannelType.GuildAnnouncement) ? ChannelType.GuildText : def.type;
  const special = def.key === 'rules' ? g.rulesChannelId : def.key === 'updates' ? g.publicUpdatesChannelId : null;
  const have = (special && g.channels.cache.get(special))
    || g.channels.cache.find(c => !c.isThread() && c.name.toLowerCase() === def.name.toLowerCase() && kind(c) === (type === ChannelType.GuildAnnouncement ? ChannelType.GuildText : type));
  if (have && !have.isThread()) {
    await (have as TextChannel).edit({ name: def.name, parent: parent.id, permissionOverwrites: overwrites, ...(def.topic && have.type !== ChannelType.GuildVoice ? { topic: def.topic } : {}), reason });
    s.channels[def.key] = have.id; did.push(`existing #${def.name} moved into place`);
    return;
  }
  const made = await g.channels.create({
    name: def.name, type, parent: parent.id, permissionOverwrites: overwrites, reason,
    ...(def.topic ? { topic: def.topic } : {}), ...(def.slowmode ? { rateLimitPerUser: def.slowmode } : {}), ...(def.userLimit ? { userLimit: def.userLimit } : {}),
    ...(type === ChannelType.GuildForum ? { availableTags: FORUM_TAGS.map(name => ({ name })) } : {}) } as Parameters<Guild['channels']['create']>[0]);
  s.channels[def.key] = made.id;
  delete s.posts[def.key as 'welcome'];   // a channel that had to be made again gets its text again
  did.push(type === ChannelType.GuildVoice ? `voice ${def.name}` : `#${def.name}`);
  await save();
}

const image = (name: string) => new AttachmentBuilder(createReadStream(path.join(ASSETS, name)), { name });
const text = (g: Guild, id?: string) => (id ? g.channels.cache.get(id) : undefined) as TextChannel | NewsChannel | undefined;

async function posts(g: Guild, s: Saved, did: string[]): Promise<void> {
  const m = (k: ChannelKey) => `<#${s.channels[k]}>`;
  const post = async (key: 'welcome' | 'rules' | 'roles' | 'ranks', banner: string, embed: EmbedBuilder, rows: ActionRowBuilder<ButtonBuilder>[] = []) => {
    if (s.posts[key]) return;
    const msg = await text(g, s.channels[key === 'ranks' ? 'roles' : key])!.send({ files: [image(banner)], embeds: [embed.setColor(ORANGE).setImage(`attachment://${banner}`)], components: rows });
    s.posts[key] = msg.id; did.push(`${key} message`); await save();
  };
  const links: [string, string][] = [...(twitchStatus.login ? [['Twitch', `https://twitch.tv/${twitchStatus.login}`] as [string, string]] : []), ...(youtubeStatus.channelUrl ? [['YouTube', youtubeStatus.channelUrl] as [string, string]] : [])];
  await post('welcome', 'welcome.png', new EmbedBuilder().setDescription(
    `This is the home of **TheGrumpyVoid**: competitive Wardogs, a healthy amount of grumbling, and good people.\n\n`
    + `**1.** Read the ${m('rules')}\n**2.** Pick your ${m('roles')}\n**3.** Say hi in ${m('general')}\n\n`
    + `Looking for people to play with? ${m('findsquad')}\nGot a question for me, about GWL or about ARACHNE? ${m('ask')}`),
    links.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(links.map(([label, url]) => new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(url)))] : []);
  await post('rules', 'rules.png', new EmbedBuilder().setDescription(RULES.map(([t, d], i) => `**${i + 1}. ${t}**\n${d}`).join('\n\n')));
  const picks = ROLES.filter(r => r.pick), buttons = picks.map(r => new ButtonBuilder().setCustomId(`role:${r.key}`).setLabel(r.pick!.label).setEmoji(r.pick!.emoji).setStyle(ButtonStyle.Secondary));
  await post('roles', 'roles.png', new EmbedBuilder().setDescription(
    `Press a button to get a role, press it again to remove it.\n\n🎯 **Wardogs**: you play it\n🤝 **Squad up**: get pinged when someone needs players\n\n`
    + `🔴 **Live pings**: when the stream starts\n🎬 **Video pings**: new videos and shorts\n📅 **Event pings**: matches and community nights`),
    [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))]);
  await post('ranks', 'ranks.png', new EmbedBuilder().setDescription(
    `Watching and chatting on Twitch earns you **mass**. The more you have, the higher your rank, and your rank here follows by itself.\n\n`
    + `**Ranks:** ${RANK_NAMES.join(' → ')}\n**Subs:** Orbit (Tier 1 and Prime), Freefall (Tier 2), Devoured (Tier 3). Every sub also opens the supporter channels.\n\n`
    + `**How to connect:** press the button, copy your code and type it in the Twitch chat. Press the button again any time to see your mass.`),
    [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId('twitch:link').setLabel('Connect Twitch / my rank').setEmoji('🪐').setStyle(ButtonStyle.Primary))]);
  if (!s.posts.ask) {
    const ask = g.channels.cache.get(s.channels.ask!);
    const guide = 'Ask about Wardogs, the GWL league, ARACHNE and how to join, the stream, or my setup.\n\n**One question per post**, with a clear title. Anyone may answer. I read them all, just not always the same day.';
    if (ask?.type === ChannelType.GuildForum) {
      const thread = await (ask as ForumChannel).threads.create({ name: 'How to ask', message: { content: guide } });
      await thread.pin().catch(() => {}); s.posts.ask = thread.id;
    } else if (ask) s.posts.ask = (await (ask as TextChannel).send({ content: guide })).id;
    did.push('question guide'); await save();
  }
}

/** Discord's own filter: slurs and sexual content, spam, mass mentions, invites to other servers. */
async function autoMod(g: Guild, s: Saved, did: string[]): Promise<void> {
  const rules = await g.autoModerationRules.fetch();
  const alert = { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: s.channels.modlog! } }, block = { type: AutoModerationActionType.BlockMessage };
  const T = AutoModerationRuleTriggerType, exemptRoles = [s.roles.mod!];
  const want = [
    { name: 'Void: slurs and sexual content', triggerType: T.KeywordPreset, triggerMetadata: { presets: [AutoModerationRuleKeywordPresetType.Slurs, AutoModerationRuleKeywordPresetType.SexualContent] } },
    { name: 'Void: spam', triggerType: T.Spam },
    { name: 'Void: mass mentions', triggerType: T.MentionSpam, triggerMetadata: { mentionTotalLimit: 6 } },
    { name: 'Void: invites to other servers', triggerType: T.Keyword, triggerMetadata: { keywordFilter: ['*discord.gg/*', '*discord.com/invite/*', '*discordapp.com/invite/*'] } },
  ];
  for (const r of want) {
    // Discord allows only one rule of the first three types, so an existing one of yours stays
    if (rules.some(x => x.name === r.name || (r.triggerType !== T.Keyword && x.triggerType === r.triggerType))) continue;
    try { await g.autoModerationRules.create({ ...r, eventType: AutoModerationRuleEventType.MessageSend, enabled: true, actions: [block, alert], exemptRoles } as any); did.push(`filter "${r.name.slice(6)}"`); }
    catch (err) { log(`Discord filter "${r.name}" not created: ${(err as Error).message}`); did.push(`filter "${r.name.slice(6)}" could not be created`); }
  }
}

// ---------------------------------------------------------------- running it
const roleOf = (g: Guild, key: RoleKey): Role | undefined => saved?.guildId === g.id && saved.roles[key] ? g.roles.cache.get(saved.roles[key]!) : undefined;
const channelOf = (g: Guild, key: ChannelKey) => saved?.guildId === g.id ? text(g, saved.channels[key]) : undefined;

// ---------------------------------------------------------------- Twitch rank and sub roles
const RANK_KEYS = RANK_NAMES.map((_, i) => `rank${i}` as RankKey), SUB_KEYS: SubKey[] = ['sub1000', 'sub2000', 'sub3000'];
const SUB_NAME: Record<string, string> = Object.fromEntries(SUB_KEYS.map(k => [k.slice(3), ROLES.find(r => r.key === k)!.name]));

let queue: Promise<unknown> = Promise.resolve();   // one at a time, so two updates never fight over the same member
const inQueue = (fn: () => Promise<void>) => { const p = queue.then(fn).catch(err => { log(`Discord ranks failed: ${(err as Error).message}`); }); queue = p; return p; };

function startRanks(): void {
  onUnlinked(ended => { void inQueue(async () => { for (const e of ended) await setRoles(e.discord_id, null, null, !!e.sub_tier); await countLinks(); }); });
  // right away on a rank-up or sub, and everyone every 10 minutes (sub ended, gifted sub, changed thresholds)
  const syncLogin = async (login: string) => { const link = await linkOfLogin(login); if (link) void inQueue(() => syncLinks([link])); };
  onHighlight(async h => { if (h.login && ['rankup', 'sub', 'resub'].includes(h.kind)) await syncLogin(h.login); });
  onMassChanged(login => { syncLogin(login).catch(err => log(`Discord ranks failed: ${(err as Error).message}`)); });
  setInterval(() => { void syncAll(); }, 10 * 60_000).unref();
}
async function countLinks(): Promise<void> { const n = (await allLinks()).length; if (n !== discordStatus.linked) { discordStatus.linked = n; notify(); } }
const syncAll = () => inQueue(async () => { await syncLinks(await allLinks()); await countLinks(); });

async function syncLinks(links: Link[]): Promise<void> {
  if (!links.length || !client?.isReady()) return;
  const subs = await subTiers(links.map(l => l.twitch_id));
  for (const l of links) {
    const tier = subs ? subs.get(l.twitch_id) ?? null : undefined;   // undefined = Twitch did not say: leave sub roles alone
    if (await setRoles(l.discord_id, rankFor(Number(l.mass ?? 0)).tier, tier, !!l.sub_tier) && tier !== undefined && tier !== l.sub_tier) await saveSubTier(l.discord_id, tier);
  }
}
/** Gives a member exactly these rank and sub roles. hadSub: Supporter came from the bot, so the bot may take it away again. */
async function setRoles(discordId: string, rank: number | null, sub: string | null | undefined, hadSub: boolean): Promise<boolean> {
  const g = guild(); if (!g || saved?.guildId !== g.id) return false;
  const m = await g.members.fetch(discordId).catch(() => null); if (!m) return false;   // left the server
  const want = new Set<RoleKey>(rank == null ? [] : [`rank${rank}`]), managed: RoleKey[] = [...RANK_KEYS];
  if (sub !== undefined) {
    managed.push(...SUB_KEYS); if (hadSub) managed.push('supporter');
    if (sub) { want.add(`sub${sub}` as SubKey); want.add('supporter'); }
  }
  try {
    for (const k of want) { const r = roleOf(g, k); if (r && !m.roles.cache.has(r.id)) await m.roles.add(r, 'Twitch rank'); }
    for (const k of managed) { const r = roleOf(g, k); if (r && !want.has(k) && m.roles.cache.has(r.id)) await m.roles.remove(r, 'Twitch rank'); }
    if (discordStatus.rankError) { discordStatus.rankError = null; notify(); }
    return true;
  } catch (err) {
    const text = (err as { code?: number }).code === 50013 ? 'The bot may not give rank roles. In Discord, open Server Settings → Roles and drag the bot\'s own role above the rank roles.' : `Rank roles: ${(err as Error).message}`;
    if (discordStatus.rankError !== text) { discordStatus.rankError = text; notify(); }
    return false;
  }
}

function describe(l: Link): string {
  const r = rankFor(Number(l.mass ?? 0)), n = (x: number) => x.toLocaleString('en-US');
  return `Connected to Twitch as **${(l.display_name ?? l.login ?? 'unknown').replace(/([*_`~|>\\])/g, '\\$1')}**.\nRank **${r.name}** with ${n(r.mass)} mass${r.next ? `, ${n(r.next.at - r.mass)} more to **${r.next.name}**` : ', the highest rank there is'}.`
    + (l.sub_tier ? `\nSub: **${SUB_NAME[l.sub_tier] ?? 'yes'}**. Thank you!` : '');
}
const linkedReply = (l: Link) => ({ content: describe(l), components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId('twitch:unlink').setLabel('Disconnect').setStyle(ButtonStyle.Secondary))] });
async function onLinkButton(i: ButtonInteraction<'cached'>): Promise<void> {
  if (i.customId === 'twitch:unlink') {
    await unlink({ discordId: i.user.id });
    await i.update({ content: 'Disconnected. Your rank roles are being removed.', components: [] });
    return;
  }
  const have = await linkOf(i.user.id);
  if (have) { await i.reply({ ...linkedReply(have), flags: MessageFlags.Ephemeral }); void inQueue(() => syncLinks([have])); return; }
  if (!twitchStatus.login) { await i.reply({ content: 'Twitch is not connected right now. Try again later.', flags: MessageFlags.Ephemeral }); return; }
  const code = newCode(i.user.id, i.user.username, l => {
    void inQueue(async () => {
      await syncLinks([l]); await countLinks();
      await i.editReply(linkedReply(await linkOf(l.discord_id) ?? l)).catch(() => {});   // the private message in Discord turns into the result
    });
  });
  await i.reply({ flags: MessageFlags.Ephemeral, content: `Type this in the Twitch chat within ${CODE_MINUTES} minutes, with the Twitch account you watch with:\n\`\`\`!link ${code}\`\`\`It also works while the stream is offline. Only type codes you got here yourself, never one somebody sent you.`,
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open Twitch chat').setURL(`https://www.twitch.tv/popout/${twitchStatus.login}/chat`))] });
}

async function onButton(i: Interaction): Promise<void> {
  if (i.isButton() && i.inCachedGuild() && i.customId.startsWith('twitch:') && i.guild.id === guild()?.id) return onLinkButton(i);
  if (!i.isButton() || !i.inCachedGuild() || !i.customId.startsWith('role:')) return;
  const def = ROLES.find(r => r.pick && r.key === i.customId.slice(5)), role = def && roleOf(i.guild, def.key);
  if (!role) { await i.reply({ content: 'That role no longer exists. A moderator can fix it.', flags: MessageFlags.Ephemeral }); return; }
  const has = i.member.roles.cache.has(role.id);
  if (has) await i.member.roles.remove(role); else await i.member.roles.add(role);
  await i.reply({ content: has ? `Removed **${role.name}**.` : `You now have **${role.name}**.`, flags: MessageFlags.Ephemeral });
}

function levelOf(m: GuildMember): Level {
  if (m.id === m.guild.ownerId || m.permissions.has(P.ManageMessages)) return 'mod';
  const sup = roleOf(m.guild, 'supporter');
  return (sup && m.roles.cache.has(sup.id)) || m.roles.cache.some(r => r.managed && /^twitch subscriber/i.test(r.name)) ? 'sub' : 'everyone';
}
const lastList = new Map<string, number>();
async function onMessage(m: Message): Promise<void> {
  if (m.author.bot || !m.inGuild() || m.guild.id !== guild()?.id || !m.member) return;
  if (/^!commands\b/i.test(m.content) && getBotConfig().enabled) {
    if (Date.now() - (lastList.get(m.channelId) ?? 0) < 20_000) return;
    lastList.set(m.channelId, Date.now());
    await m.reply(`Commands: ${['!rank', ...commandNames('discord')].join(' ')}`);
    return;
  }
  if (/^!rank\b/i.test(m.content) && getBotConfig().enabled) {
    if (Date.now() - (lastList.get(`rank:${m.author.id}`) ?? 0) < 10_000) return;
    lastList.set(`rank:${m.author.id}`, Date.now());
    const l = await linkOf(m.author.id), where = saved?.channels.roles ? `<#${saved.channels.roles}>` : 'the roles channel';
    await m.reply({ content: l ? describe(l) : `Connect your Twitch account in ${where} first.`, allowedMentions: { parse: [], repliedUser: false } });
    return;
  }
  const reply = await answer('discord', { id: m.author.id, name: m.member.displayName, login: m.author.username, level: levelOf(m.member) }, m.content, async () => ({
    channel: twitchStatus.login ?? undefined, uptime: uptime(twitchStatus.startedAt) ?? 'exactly 0 minutes, the stream is offline', title: twitchStatus.title ?? 'nothing, offline right now',
    game: twitchStatus.game ?? 'nothing, offline right now', viewers: String(twitchStatus.viewers ?? 0), rank: undefined }));
  if (reply) await m.reply({ content: reply.slice(0, 1900), allowedMentions: { parse: [], repliedUser: false } });
}

const logLine = async (g: Guild, color: number, description: string) => { await channelOf(g, 'modlog')?.send({ embeds: [new EmbedBuilder().setColor(color).setDescription(description.slice(0, 4000)).setTimestamp()] }); };
async function onDelete(m: Message | PartialMessage): Promise<void> {
  if (!m.guild || m.guild.id !== guild()?.id || m.author?.bot || m.channelId === saved?.channels.modlog) return;
  const what = m.partial ? '*(sent before the bot was running, so the text is unknown)*' : m.content || '*(no text)*';
  await logLine(m.guild, 0xff6b6b, `**Message deleted** in <#${m.channelId}>${m.author ? ` by <@${m.author.id}>` : ''}\n${what}`);
}
async function onJoin(m: GuildMember): Promise<void> {
  if (m.guild.id !== guild()?.id || m.user.bot) return;
  const known = await linkOf(m.id); if (known) void inQueue(() => syncLinks([known]));   // came back: gets the rank back
  const cfg = getBotConfig().discord, days = Math.floor((Date.now() - m.user.createdTimestamp) / 86_400_000);
  await logLine(m.guild, 0x4fd18b, `**Joined** <@${m.id}> (${m.user.username}), account is ${days} day${days === 1 ? '' : 's'} old${days < 7 ? ' ⚠️ new account' : ''}`);
  const msg = cfg.welcome && render(cfg.welcomeMessage, { user: `<@${m.id}>`, roles: saved?.channels.roles ? `<#${saved.channels.roles}>` : 'roles', rules: saved?.channels.rules ? `<#${saved.channels.rules}>` : 'rules' });
  if (msg) await channelOf(m.guild, 'general')?.send({ content: msg, allowedMentions: { users: [m.id] } });
}
async function onLeave(m: GuildMember | PartialGuildMember): Promise<void> {
  if (m.guild.id === guild()?.id && !m.user.bot) await logLine(m.guild, 0x9a90c0, `**Left** ${m.user.username}`);
}

/** New video post: ping, title, short description and the link, which Discord turns into a playable preview. False = could not post yet. */
export async function postVideo(v: Video): Promise<boolean> {
  const g = guild(); if (!g || !client?.isReady()) return false;
  const ch = channelOf(g, 'videos') ?? channelOf(g, 'announcements'); if (!ch) return false;
  const role = roleOf(g, 'videos'), title = v.title.replace(/([*_`~|>\\])/g, '\\$1'), about = shorten(v.description);
  const line = render(getBotConfig().discord.videoMessage, { kind: v.short ? 'short' : 'video', title, url: v.url }) ?? `**${title}**`;
  await ch.send({ content: [`${role ? `<@&${role.id}> ` : ''}${line}`, ...(about ? [`> ${about}`] : []), ...(line.includes(v.url) ? [] : [v.url])].join('\n').slice(0, 1900), allowedMentions: { roles: role ? [role.id] : [] } });
  return true;
}

/** Go-live post, once per stream. It is edited when the stream ends. */
export async function onStream(s: StreamInfo | null): Promise<void> {
  const g = guild(), cfg = getBotConfig().discord;
  if (!g || !saved || saved.guildId !== g.id) return;
  const ch = channelOf(g, 'live'); if (!ch) return;
  if (s) {
    if (saved.live?.stream === s.id) {
      if (saved.live.ended) { saved.live.ended = false; await save(); }
      return;
    }
    const fresh = Date.now() - Date.parse(s.startedAt) < 30 * 60_000;   // hub started in the middle of a stream: stay quiet
    saved.live = { stream: s.id, message: null, startedAt: s.startedAt }; await save();
    if (!cfg.goLive || !fresh) return;
    const url = `https://twitch.tv/${s.login}`, role = roleOf(g, 'live');
    const line = render(cfg.goLiveMessage, { channel: s.name, title: s.title || 'Live', game: s.game || 'something', url }) ?? `${s.name} is live!`;
    const embed = new EmbedBuilder().setColor(ORANGE).setAuthor({ name: `${s.name} is live` }).setTitle((s.title || 'Live now').slice(0, 250)).setURL(url).setTimestamp(new Date(s.startedAt));
    if (s.game) embed.addFields({ name: 'Playing', value: s.game });
    if (s.thumbnail) embed.setImage(`${s.thumbnail.replace('{width}', '1280').replace('{height}', '720')}?t=${Date.now()}`);
    const msg = await ch.send({ content: `${role ? `<@&${role.id}> ` : ''}${line}`, embeds: [embed], allowedMentions: { roles: role ? [role.id] : [] },
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Watch now').setURL(url))] });
    saved.live.message = msg.id; await save();
  } else if (saved.live && !saved.live.ended) {
    const l = saved.live; l.ended = true; await save();
    if (!l.message) return;
    const msg = await ch.messages.fetch(l.message).catch(() => null); if (!msg) return;
    await msg.edit({ content: `The stream has ended. It ran for ${uptime(l.startedAt)}.`, embeds: msg.embeds.map(e => EmbedBuilder.from(e).setColor(0x6d6e71).setImage(null).setAuthor({ name: 'Stream ended' })), components: [] });
  }
}

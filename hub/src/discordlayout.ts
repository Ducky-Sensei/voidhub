import { ChannelType, PermissionFlagsBits as P } from 'discord.js';

/** What "Build server" creates. Nothing here is ever deleted or renamed by the bot afterwards. */
export type RoleKey = 'void' | 'mod' | 'supporter' | 'live' | 'videos' | 'events' | 'wardogs' | 'squad';
export type RoleDef = { key: RoleKey; name: string; color: number; hoist: boolean; permissions: bigint[]; pick?: { label: string; emoji: string } };

export const EVERYONE = [P.ViewChannel, P.CreateInstantInvite, P.ChangeNickname, P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.EmbedLinks,
  P.AttachFiles, P.AddReactions, P.UseExternalEmojis, P.ReadMessageHistory, P.UseApplicationCommands, P.Connect, P.Speak, P.Stream, P.UseVAD];
const MOD = [P.ViewAuditLog, P.KickMembers, P.BanMembers, P.ModerateMembers, P.ManageMessages, P.ManageThreads, P.ManageNicknames, P.MuteMembers, P.DeafenMembers, P.MoveMembers, P.MentionEveryone];
/** The invite link asks for exactly this: enough to build and run the server, but not Administrator. */
export const BOT_PERMISSIONS = [...new Set([...EVERYONE, ...MOD, P.ManageRoles, P.ManageChannels, P.ManageGuild])];

// highest first
export const ROLES: RoleDef[] = [
  { key: 'void', name: 'The Void', color: 0xff8a3d, hoist: true, permissions: [] },
  { key: 'mod', name: 'Moderator', color: 0x4fd18b, hoist: true, permissions: MOD },
  { key: 'supporter', name: 'Supporter', color: 0xff6fb1, hoist: true, permissions: [] },
  { key: 'wardogs', name: 'Wardogs', color: 0xb48cff, hoist: false, permissions: [], pick: { label: 'Wardogs', emoji: '🎯' } },
  { key: 'squad', name: 'Squad up', color: 0x5ad1ff, hoist: false, permissions: [], pick: { label: 'Squad up', emoji: '🤝' } },
  { key: 'live', name: 'Live pings', color: 0, hoist: false, permissions: [], pick: { label: 'Live pings', emoji: '🔴' } },
  { key: 'videos', name: 'Video pings', color: 0, hoist: false, permissions: [], pick: { label: 'Video pings', emoji: '🎬' } },
  { key: 'events', name: 'Event pings', color: 0, hoist: false, permissions: [], pick: { label: 'Event pings', emoji: '📅' } },
];

/** open: everyone talks · read: everyone reads, staff posts · subs / subsRead: supporters only · staff: hidden from members */
export type Access = 'open' | 'read' | 'subs' | 'subsRead' | 'staff' | 'staffRead';
export type ChannelKey = 'welcome' | 'rules' | 'roles' | 'live' | 'videos' | 'announcements' | 'general' | 'wardogs' | 'findsquad' | 'clips' | 'offtopic' | 'ask'
  | 'sublounge' | 'previews' | 'subvoice' | 'lobby' | 'squad1' | 'squad2' | 'afk' | 'modchat' | 'modlog' | 'updates';
export type ChannelDef = { key: ChannelKey; name: string; type: ChannelType.GuildText | ChannelType.GuildVoice | ChannelType.GuildAnnouncement | ChannelType.GuildForum;
  access: Access; topic?: string; slowmode?: number; userLimit?: number };
export type CategoryDef = { key: string; name: string; access: Access; channels: ChannelDef[] };

const T = ChannelType.GuildText, V = ChannelType.GuildVoice;
export const LAYOUT: CategoryDef[] = [
  { key: 'start', name: 'START HERE', access: 'read', channels: [
    { key: 'welcome', name: 'welcome', type: T, access: 'read', topic: 'What this place is and where to go.' },
    { key: 'rules', name: 'rules', type: T, access: 'read', topic: 'Short and enforced.' },
    { key: 'roles', name: 'roles', type: T, access: 'read', topic: 'Pick what you want to see and get pinged for.' },
  ] },
  { key: 'stream', name: 'STREAM', access: 'read', channels: [
    { key: 'live', name: 'live-now', type: T, access: 'read', topic: 'Posts itself when the stream starts.' },
    { key: 'videos', name: 'videos', type: T, access: 'read', topic: 'New videos and shorts from YouTube, posted by themselves.' },
    { key: 'announcements', name: 'announcements', type: ChannelType.GuildAnnouncement, access: 'read', topic: 'Schedule, videos, events and changes.' },
  ] },
  { key: 'community', name: 'COMMUNITY', access: 'open', channels: [
    { key: 'general', name: 'general', type: T, access: 'open', topic: 'Talk about anything that fits the rules.' },
    { key: 'wardogs', name: 'wardogs', type: T, access: 'open', topic: 'Loadouts, maps, patches and match talk.' },
    { key: 'findsquad', name: 'find-a-squad', type: T, access: 'open', topic: 'Say when you play, your region and how many you need. Ping the Squad up role.', slowmode: 30 },
    { key: 'clips', name: 'clips', type: T, access: 'open', topic: 'Your best and worst moments.' },
    { key: 'offtopic', name: 'off-topic', type: T, access: 'open', topic: 'Everything else.' },
  ] },
  { key: 'questions', name: 'QUESTIONS', access: 'open', channels: [
    { key: 'ask', name: 'ask-the-void', type: ChannelType.GuildForum, access: 'open', topic: 'One question per post. Pick a tag, use a clear title and search first: it may already be answered.' },
  ] },
  { key: 'subs', name: 'SUPPORTERS', access: 'subs', channels: [
    { key: 'sublounge', name: 'inner-orbit', type: T, access: 'subs', topic: 'For the people who feed the Void.' },
    { key: 'previews', name: 'early-previews', type: T, access: 'subsRead', topic: 'Videos and thumbnails before everyone else sees them.' },
    { key: 'subvoice', name: 'Inner Orbit', type: V, access: 'subs' },
  ] },
  { key: 'voice', name: 'VOICE', access: 'open', channels: [
    { key: 'lobby', name: 'Lobby', type: V, access: 'open' },
    { key: 'squad1', name: 'Squad 1', type: V, access: 'open', userLimit: 6 },
    { key: 'squad2', name: 'Squad 2', type: V, access: 'open', userLimit: 6 },
    { key: 'afk', name: 'AFK', type: V, access: 'open' },
  ] },
  { key: 'staff', name: 'STAFF', access: 'staff', channels: [
    { key: 'modchat', name: 'mod-chat', type: T, access: 'staff', topic: 'Staff only.' },
    { key: 'modlog', name: 'mod-log', type: T, access: 'staffRead', topic: 'Joins, leaves, deleted messages and spam alerts, written by the bot.' },
    { key: 'updates', name: 'discord-updates', type: T, access: 'staffRead', topic: 'Messages from Discord itself.' },
  ] },
];
export const FORUM_TAGS = ['Wardogs', 'GWL and ARACHNE', 'Stream', 'Setup and gear', 'Other'];

export const RULES: [string, string][] = [
  ['Be decent', 'No hate, harassment, racism, sexism, homophobia or transphobia. Banter is fine, targeting people is not.'],
  ['Keep it clean', 'No NSFW, gore, or anything illegal. That includes names and profile pictures.'],
  ['No spam', 'No walls of caps, mass mentions, copy-pastes or begging for roles.'],
  ['No ads without asking', 'Ask a moderator before posting your own server, channel or shop. Clips of you playing are welcome in the clips channel.'],
  ['No cheats', 'No cheats, exploits, account trading, or talk about how to get them.'],
  ['Protect privacy', 'Never post personal information, yours or anyone else\'s.'],
  ['Staff decide', 'If a moderator asks you to stop, stop. Questions about a decision go to them in private.'],
];

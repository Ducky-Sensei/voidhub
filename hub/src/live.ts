import type { WebSocket } from 'ws';
import { awayStatus } from './away.js';
import { obsStatus } from './obs.js';
import { twitchStatus } from './twitch.js';
import { seStatus } from './streamelements.js';
import { twitchBotStatus } from './twitchbot.js';
import { discordStatus } from './discord.js';
import { youtubeStatus } from './youtube.js';

/**
 * The live channel. Every page holds one WebSocket to the hub:
 *   overlay  – the "Void overlay" browser source in OBS: plays stream sounds (draws nothing)
 *   control  – your dashboard; sends commands, receives state, status and new events
 *   widget   – stream modules in OBS (chat box, alerts); receive chat messages and alerts
 */
export type Role = 'overlay' | 'control' | 'widget';
const ROLES: Role[] = ['overlay', 'control', 'widget'];
const MAX_MESSAGE = 8 * 1024;
const BUILD = String(Date.now());   // changes with every hub (re)start

const clients = new Map<WebSocket, Role>();
const obsPages = new Map<WebSocket, string>();
/** Is this page open inside OBS right now? */
export const openInObs = (path: string) => [...obsPages.values()].includes(path);
type CommandHandler = (cmd: string, value: unknown) => Promise<void>;
let commandHandler: CommandHandler = async () => {};
export const setCommandHandler = (fn: CommandHandler) => { commandHandler = fn; };

export function broadcast(msg: unknown, roles?: Role[]): void {
  const data = JSON.stringify(msg);
  for (const [ws, role] of clients) if ((!roles || roles.includes(role)) && ws.readyState === 1) ws.send(data);
}

export function status() {
  const counts = { overlay: 0, control: 0, widget: 0 };
  for (const role of clients.values()) counts[role]++;
  return { t: 'status', clients: counts, obs: obsStatus, away: awayStatus(), twitch: twitchStatus, streamelements: seStatus, twitchBot: twitchBotStatus, discord: discordStatus, youtube: youtubeStatus };
}
export const broadcastStatus = () => broadcast(status(), ['control']);

export function attach(ws: WebSocket, roleParam: unknown, log: (m: string) => void, page?: unknown): void {
  const role = ROLES.includes(roleParam as Role) ? (roleParam as Role) : null;
  if (!role) { ws.close(1008, 'unknown role'); return; }
  clients.set(ws, role);
  if (typeof page === 'string') obsPages.set(ws, page);
  ws.send(JSON.stringify({ t: 'hello', build: BUILD }));   // pages reload themselves when the hub was updated
  broadcastStatus();

  ws.on('message', async raw => {
    const text = raw.toString();
    if (text.length > MAX_MESSAGE) return;
    let msg: any;
    try { msg = JSON.parse(text); } catch { return; }
    if (role === 'control' && msg.t === 'cmd' && typeof msg.cmd === 'string') {
      try { await commandHandler(msg.cmd, msg.value); }
      catch (err) { ws.send(JSON.stringify({ t: 'error', error: (err as Error).message })); }
    }
  });
  ws.on('close', () => {
    clients.delete(ws); obsPages.delete(ws);
    broadcastStatus();
  });
  ws.on('error', err => log(`live socket error (${role}): ${err.message}`));
}

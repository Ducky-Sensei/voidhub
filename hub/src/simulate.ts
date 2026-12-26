import { broadcast } from './live.js';
import { highlight, type Highlight } from './highlights.js';
import { RANK_NAMES } from './settings.js';

/**
 * Fake viewers and events for testing the stream modules, dashboard and sounds.
 * Goes through the same paths as real Twitch events but is never written to the database,
 * so statistics, ranks and the event log stay clean.
 */
const NAMES = ['clutchgoblin', 'mead_enjoyer', 'lurker_42', 'xX_valkyrie', 'snusdealer', 'wardog_main', 'NightOwl', 'pixelpanda'];
const COLORS = ['#1E90FF', '#FF4500', '#2E8B57', '#DAA520', '#8A2BE2', '#FF69B4', '#00CED1', ''];
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

export function simulateChat(text: string, tier?: number): void {
  const i = Math.floor(Math.random() * NAMES.length);
  broadcast({
    t: 'chat', id: `test-${Date.now()}`, ts: new Date().toISOString(), userId: `test-${i}`, name: NAMES[i], color: COLORS[i],
    text, fragments: [{ type: 'text', text }], badges: Math.random() < 0.4 ? ['subscriber'] : [],
    tier: tier ?? Math.floor(Math.random() * 4), test: true,
  }, ['control', 'widget']);
}

export const SIMULATIONS = ['chat', 'first_chat', 'follow', 'sub', 'prime', 'resub', 'gift', 'bits', 'raid', 'donation', 'rankup'] as const;
export type Simulation = typeof SIMULATIONS[number];

export async function simulate(kind: Simulation, opts: { text?: string; tier?: number } = {}): Promise<void> {
  const user = pick(NAMES);
  const samples: Record<Exclude<Simulation, 'chat'>, Highlight> = {
    first_chat: { kind: 'first_chat', user, message: 'hey, first time here! nice stream' },
    follow: { kind: 'follow', user },
    sub: { kind: 'sub', user, tierName: 'Tier 1' },
    prime: { kind: 'sub', user, tierName: 'Tier 1', prime: true },
    resub: { kind: 'resub', user, amount: 7, tierName: 'Tier 1', message: '7 months in the void and counting' },
    gift: { kind: 'gift', user, amount: 5, tierName: 'Tier 1' },
    bits: { kind: 'bits', user, amount: 500, message: 'that clutch deserved it' },
    raid: { kind: 'raid', user, amount: 42 },
    donation: { kind: 'donation', user, amount: 5, currency: 'EUR', message: 'for the coffee fund' },
    rankup: { kind: 'rankup', user, tier: opts.tier ?? 4, tierName: RANK_NAMES[opts.tier ?? 4] },
  };
  if (kind === 'chat') return simulateChat(opts.text || 'hello from a test viewer o/', opts.tier);
  if (kind === 'first_chat') simulateChat(samples.first_chat.message!, 0);
  await highlight(samples[kind], { test: true });
}

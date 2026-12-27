import { getState, setState } from './secrets.js';
import { broadcast, broadcastStatus } from './live.js';
import { BREAK_SCENE, ensureBreakScene, muteMics, obsStatus, pageReady, onScene, sceneExists, switchScene, unmute } from './obs.js';

/**
 * Break screen: a full-screen page with chat (OBS scene "Void break"), started from the dashboard.
 * The OBS scene is what counts: switching to it by hand (hotkey, Stream Deck) starts a break, leaving it ends the break.
 */
export const AWAY_MODES = {
  brb: { title: 'Be right back', line: 'Keep the chat warm. The Void returns shortly.', minutes: 5 },
  afk: { title: 'AFK', line: 'Away from the keyboard, not from your messages.', minutes: 10 },
  food: { title: 'Food break', line: 'Even the Void has to be fed.', minutes: 15 },
  starting: { title: 'Starting soon', line: 'The Void is waking up. Say hi while you wait.', minutes: 10 },
  ending: { title: 'Stream over', line: 'Thanks for feeding the Void. See you next time.', minutes: 5 },
} as const;
export type AwayMode = keyof typeof AWAY_MODES;

type State = { active: boolean; mode: AwayMode; text: string; until: number | null; since: number; back: string | null; /** last scene that was not the break */ last: string | null; muted: string[]; muteMic: boolean };
let state: State = { active: false, mode: 'brb', text: '', until: null, since: 0, back: null, last: null, muted: [], muteMic: true };
let log: (m: string) => void = () => {};
/** Things that did not work but should not stop a break. */
let problem = '';

/** For the dashboard. leftMs instead of a time of day: the clocks of the Pi and the PC can differ. */
export const awayStatus = () => ({ active: state.active, mode: state.mode, leftMs: state.until && state.until - Date.now(), back: state.back, micMuted: state.muted.length > 0, muteMic: state.muteMic, problem });
/** For the page in OBS. */
export function awayView() {
  const m = AWAY_MODES[state.mode];
  return { t: 'away', active: state.active, mode: state.mode, title: m.title, line: state.text || m.line, leftMs: state.until && state.until - Date.now() };
}
async function changed(): Promise<void> {
  broadcast(awayView(), ['widget']); broadcastStatus();
  await setState('away', state);
}

let queue: Promise<unknown> = Promise.resolve();   // one change at a time: OBS reports scene changes while a button is still being handled
function inQueue<T>(fn: () => Promise<T>): Promise<T> { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; }

const minutesOf = (v: unknown, fallback: number) => { const n = Number(v ?? fallback); if (!Number.isFinite(n) || n < 0 || n > 240) throw new Error('minutes must be between 0 and 240'); return n; };

export const startAway = (input: { mode?: unknown; minutes?: unknown; text?: unknown }) => inQueue(async () => {
  const mode = input.mode as AwayMode;
  if (typeof mode !== 'string' || !Object.hasOwn(AWAY_MODES, mode)) throw new Error('unknown break');
  const minutes = minutesOf(input.minutes, AWAY_MODES[mode].minutes), text = String(input.text ?? '').trim().slice(0, 120);
  await ensureBreakScene(); problem = '';
  const before = structuredClone(state), wasThere = obsStatus.scene === BREAK_SCENE;
  Object.assign(state, { active: true, mode, text, since: Date.now(), until: minutes ? Date.now() + minutes * 60_000 : null, back: wasThere ? state.back ?? state.last : obsStatus.scene });
  try {
    await mute();   // before the switch, so nothing slips through
    broadcast(awayView(), ['widget']);   // the right text is there before the scene appears
    if (!await pageReady('away')) problem = 'the break page does not load in OBS';
    if (!wasThere) await switchScene(BREAK_SCENE);
  } catch (err) { const muted = state.muted; state = before; state.muted = muted; if (!state.active) await unmuteAll(); await changed(); throw err; }
  await changed();
});
export const endAway = () => inQueue(async () => {
  if (!state.active) return;
  // first the timer goes away, so viewers never see a countdown when you are already back
  Object.assign(state, { active: false, until: null, text: '' }); broadcast(awayView(), ['widget']);
  let to: string | null = null;
  for (const s of [state.back, state.last]) if (!to && s && s !== BREAK_SCENE && await sceneExists(s)) to = s;
  try { if (to && obsStatus.scene === BREAK_SCENE) await switchScene(to); }
  finally { await finish(); }
  if (!to) throw new Error('the break is over, but now choose your scene in OBS');
});
export const extendAway = (minutes: unknown) => inQueue(async () => {
  if (!state.active) throw new Error('no break is running');
  const n = Number(minutes); if (!Number.isFinite(n) || !n || Math.abs(n) > 240) throw new Error('minutes must be between -240 and 240');
  if (state.until || n > 0) state.until = Math.max(Date.now(), Math.max(Date.now(), state.until ?? 0) + n * 60_000);
  await changed();
});
export const setMuteMic = (on: boolean) => inQueue(async () => {
  state.muteMic = on;
  if (state.active) { if (on) await mute(); else await unmuteAll(); }
  await changed();
});

async function mute(): Promise<void> {
  if (!state.muteMic) return;
  const { muted, failed } = await muteMics();
  for (const m of muted) if (!state.muted.includes(m)) state.muted.push(m);
  if (failed.length) problem = `could not mute ${failed.join(', ')}`;
}
/** Only microphones that the hub muted itself. What cannot be reached now is tried again when OBS is back. */
async function unmuteAll(): Promise<void> { state.muted = await unmute(state.muted); }
async function finish(): Promise<void> { problem = ''; Object.assign(state, { active: false, until: null, text: '' }); await unmuteAll(); await changed(); }

export async function startAwayScreen(logger: (m: string) => void): Promise<void> {
  log = logger;
  const saved = await getState<Partial<State>>('away');
  if (saved) { state = { ...state, ...saved }; if (!Object.hasOwn(AWAY_MODES, state.mode)) state.mode = 'brb'; }
  onScene((scene, previous) => {
    inQueue(async () => {
      if (scene !== BREAK_SCENE && scene !== state.last) { state.last = scene; await setState('away', state); }
      if (obsStatus.scene !== scene) return;   // already moved on
      if (scene === BREAK_SCENE && !state.active) {
        Object.assign(state, { active: true, mode: 'brb', text: '', until: null, since: Date.now(), back: (previous !== BREAK_SCENE && previous) || state.last });
        await mute(); await changed();
      } else if (scene !== BREAK_SCENE && (state.active || state.muted.length)) await finish();
    }).catch(err => log(`break screen: ${(err as Error).message}`));
  });
}

import { OBSWebSocket, EventSubscription } from 'obs-websocket-js';
import { recordEvent } from './events.js';

/**
 * Link to OBS via its built-in WebSocket server (v5). Keeps the hub aware of the current scene and
 * of streaming/recording state, logs those changes as events, and can place the stream modules in a scene.
 */
let target = process.env.OBS_URL ?? '';
const PASSWORD = process.env.OBS_PASSWORD || undefined;
export const OVERLAY_SOURCE = 'Void overlay';
// OBS audio tracks the overlay's sounds go to. Default 4 = your "Stream" track, so sounds are on stream
// but stay out of the separate Microphone/Game/Discord recording tracks.
const SOUND_TRACKS = (process.env.OBS_SOUND_TRACKS ?? '4').split(',').map(s => s.trim()).filter(Boolean);

/** Route the hub's sources' audio to SOUND_TRACKS only (new OBS sources default to every track). */
async function routeOverlayAudio(): Promise<void> {
  const { inputs } = await obs.call('GetInputList', { inputKind: 'browser_source' });
  const ours = [OVERLAY_SOURCE, 'Void chat', 'Void alerts'];
  const tracks: Record<string, boolean> = {};
  for (let t = 1; t <= 6; t++) tracks[String(t)] = SOUND_TRACKS.includes(String(t));
  for (const i of inputs) if (ours.includes(String(i.inputName)))
    await obs.call('SetInputAudioTracks', { inputName: String(i.inputName), inputAudioTracks: tracks });
}

export type ObsStatus = { configured: boolean; connected: boolean; scene: string | null; streaming: boolean; recording: boolean; error: string | null };
export const obsStatus: ObsStatus = { configured: !!target, connected: false, scene: null, streaming: false, recording: false, error: null };

const obs = new OBSWebSocket();
let notify: () => void = () => {};
let log: (m: string) => void = () => {};
let retryTimer: NodeJS.Timeout | null = null;

function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; if (!obsStatus.connected && !connecting) void connect(); }, 5000);
}

let started = false;
/** On the Pi, OBS runs on another computer: your PC tells the hub its address (access.ts). */
export function setObsHost(ip: string): void {
  const next = `ws://${ip}:${/:(\d+)\/?$/.exec(target)?.[1] ?? '4455'}`;
  if (next === target && obsStatus.connected) {
    // after a crash of the PC the old connection can look alive: ask OBS something, and start over when no answer comes
    void Promise.race([obs.call('GetVersion'), new Promise((_, no) => setTimeout(() => no(new Error('')), 4000).unref())])
      .catch(() => { obsStatus.connected = false; void connect(); });
    return;
  }
  target = next; obsStatus.configured = true;
  if (!started) return;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  void connect();   // right away: an attempt to a switched-off PC can hang for a while
}

/** Browser sources made while the hub still ran on the PC point to localhost: send them to the hub's new address. */
async function moveSources(): Promise<void> {
  if (!process.env.OVERLAY_BASE) return;
  const { inputs } = await obs.call('GetInputList', { inputKind: 'browser_source' });
  for (const i of inputs) {
    const inputName = String(i.inputName), { inputSettings } = await obs.call('GetInputSettings', { inputName });
    const url = String(inputSettings.url ?? ''), moved = url.replace(/^http:\/\/(localhost|127\.0\.0\.1):8620(?=\/|$)/, HUB_URL);
    if (moved !== url) { await obs.call('SetInputSettings', { inputName, inputSettings: { url: moved }, overlay: true }); log(`OBS source "${inputName}" now uses ${moved}`); }
  }
}

let attempt = 0, connecting = false;
async function connect() {
  const mine = ++attempt; connecting = true;
  try {
    let timer!: NodeJS.Timeout;
    await Promise.race([
      obs.connect(target, PASSWORD, { eventSubscriptions: EventSubscription.General | EventSubscription.Scenes | EventSubscription.Outputs }),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error('')), 8000); }),
    ]).finally(() => clearTimeout(timer));
    const [scene, stream, record] = await Promise.all([
      obs.call('GetCurrentProgramScene'), obs.call('GetStreamStatus'), obs.call('GetRecordStatus')]);
    connecting = false;
    Object.assign(obsStatus, {
      connected: true, error: null, scene: scene.currentProgramSceneName,
      streaming: stream.outputActive, recording: record.outputActive });
    log(`OBS connected (scene "${obsStatus.scene}")`);
    await moveSources().catch(err => log(`could not update OBS sources: ${(err as Error).message}`));
    await routeOverlayAudio().catch(err => log(`could not set overlay audio tracks: ${(err as Error).message}`));
    await recordEvent('obs', 'connected', { scene: obsStatus.scene, streaming: obsStatus.streaming, recording: obsStatus.recording });
  } catch (err) {
    if (mine !== attempt) return;   // a newer attempt took over
    connecting = false; void obs.disconnect().catch(() => {});
    const raw = (err as Error).message;
    const msg = !raw || raw === 'Error'
      ? 'no answer from OBS (is OBS open and its WebSocket server enabled?)'
      : /auth/i.test(raw) ? `wrong OBS password (${raw})` : raw;
    if (obsStatus.error !== msg) log(`OBS not reachable: ${msg}`);
    Object.assign(obsStatus, { connected: false, error: msg });
    scheduleReconnect();
  }
  notify();
}

export function startObs(onChange: () => void, logger: (m: string) => void): void {
  notify = onChange; log = logger;
  started = true;
  if (!target) { log('OBS_URL not set: OBS link disabled'); return; }

  obs.on('ConnectionClosed', () => {
    if (!obsStatus.connected) return;   // part of a failed attempt, which retries by itself
    log('OBS connection closed');
    obsStatus.connected = false; notify(); scheduleReconnect();
  });
  obs.on('CurrentProgramSceneChanged', ({ sceneName }) => {
    obsStatus.scene = sceneName; notify();
    void recordEvent('obs', 'scene_changed', { scene: sceneName });
  });
  obs.on('StreamStateChanged', ({ outputActive, outputState }) => {
    obsStatus.streaming = outputActive; notify();
    if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' || outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED')
      void recordEvent('obs', outputActive ? 'stream_started' : 'stream_stopped', { scene: obsStatus.scene });
  });
  obs.on('RecordStateChanged', ({ outputActive, outputState, outputPath }) => {
    obsStatus.recording = outputActive; notify();
    if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' || outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED')
      void recordEvent('obs', outputActive ? 'record_started' : 'record_stopped', { scene: obsStatus.scene, path: outputPath ?? null });
  });
  void connect();
}

/**
 * Stream modules the hub can place in OBS. Each is one shared browser source: adding it to more scenes
 * reuses the same source, so it keeps its state everywhere. Sizes/positions are starting points;
 * move them freely in OBS afterwards.
 */
export const MODULES = {
  // sound player only (stream sounds come from here); it draws nothing, so its size doesn't matter
  overlay: { source: OVERLAY_SOURCE, path: '/overlay?obs=1',
    place: (_w: number, _h: number) => ({ width: 16, height: 16, x: 0, y: 0 }) },
  chat: { source: 'Void chat', path: '/widgets/chat',
    place: (w: number, h: number) => { const cw = Math.round(h * 0.34), ch = Math.round(h * 0.42); return { width: cw, height: ch, x: w - cw - Math.round(h * 0.02), y: Math.round(h * 0.3) }; } },
  alerts: { source: 'Void alerts', path: '/widgets/alerts',
    place: (w: number, h: number) => { const aw = Math.round(h * 0.75), ah = Math.round(h * 0.16); return { width: aw, height: ah, x: Math.round((w - aw) / 2), y: Math.round(h * 0.06) }; } },
} as const;
export type ModuleKind = keyof typeof MODULES;
const HUB_URL = (process.env.OVERLAY_BASE || 'http://localhost:8620').replace(/\/+$/, '');

/** Put a module into the current scene (reusing its source if it exists in another scene). */
export async function addModuleToCurrentScene(kind: ModuleKind): Promise<{ scene: string; created: boolean; reused: boolean }> {
  if (!obsStatus.connected) throw new Error('OBS is not connected');
  const mod = MODULES[kind];
  const { currentProgramSceneName: scene } = await obs.call('GetCurrentProgramScene');
  const { sceneItems } = await obs.call('GetSceneItemList', { sceneName: scene });
  if (sceneItems.some(i => i.sourceName === mod.source)) return { scene, created: false, reused: false };

  const { baseWidth, baseHeight } = await obs.call('GetVideoSettings');
  const p = mod.place(baseWidth, baseHeight);
  const { inputs } = await obs.call('GetInputList', { inputKind: 'browser_source' });
  const exists = inputs.some(i => i.inputName === mod.source);
  const { sceneItemId } = exists
    ? await obs.call('CreateSceneItem', { sceneName: scene, sourceName: mod.source })
    : await obs.call('CreateInput', {
        sceneName: scene, inputName: mod.source, inputKind: 'browser_source',
        inputSettings: { url: HUB_URL + mod.path, width: p.width, height: p.height, reroute_audio: true, shutdown: false } });
  await obs.call('SetSceneItemTransform', {
    sceneName: scene, sceneItemId,
    sceneItemTransform: { positionX: p.x, positionY: p.y, alignment: 5, scaleX: 1, scaleY: 1 } });
  await routeOverlayAudio();
  await recordEvent('obs', 'module_added', { module: kind, scene, reused: exists });
  return { scene, created: true, reused: exists };
}

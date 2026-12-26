// Void sounds. Built-ins are synthesized with Web Audio (no files needed);
// custom sounds are files in the hub's sounds folder, referenced as "file:<name>".
let ctx = null, bus = null;
const ac = () => (ctx ??= new AudioContext());
// everything goes through a limiter with headroom, so stacked sounds never clip the stream
function output() {
  if (bus) return bus;
  const c = ac(), headroom = c.createGain(), lim = c.createDynamicsCompressor();
  headroom.gain.value = 0.5;
  lim.threshold.value = -8; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.2;
  headroom.connect(lim).connect(c.destination);
  return (bus = headroom);
}

function envelope(gain, t, attack, decay, peak) {
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(peak, t + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
}
function tone(out, freq, t, dur, type = 'sine', vol = 0.5, slideTo) {
  const c = ac(), o = c.createOscillator(), g = c.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  envelope(g, t, 0.01, dur, vol);
  o.connect(g).connect(out); o.start(t); o.stop(t + dur + 0.05);
}
function noise(out, t, dur, vol, f0, f1, q = 1) {
  const c = ac(), len = Math.ceil(c.sampleRate * dur), buf = c.createBuffer(1, len, c.sampleRate), d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
  src.buffer = buf; f.type = 'bandpass'; f.Q.value = q;
  f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur);
  envelope(g, t, dur * 0.3, dur * 0.7, vol);
  src.connect(f).connect(g).connect(out); src.start(t); src.stop(t + dur);
}

const SYNTHS = {
  // levels balanced by measuring them in OBS (all peak around -15 dB at default volume)
  pop: (o, t) => { tone(o, 620, t, 0.16, 'sine', 1.3, 170); tone(o, 1400, t, 0.03, 'triangle', 0.45); },
  whoosh: (o, t) => noise(o, t, 0.6, 1.6, 300, 3200, 0.8),
  chime: (o, t) => { tone(o, 880, t, 0.7, 'sine', 0.4); tone(o, 1318.5, t + 0.12, 0.9, 'sine', 0.35); },
  fanfare: (o, t) => [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(o, f, t + i * 0.09, i === 3 ? 0.9 : 0.35, 'triangle', 0.35)),
  coins: (o, t) => { for (let i = 0; i < 7; i++) tone(o, 1800 + Math.random() * 1400, t + i * 0.055, 0.09, 'square', 0.32); },
  warp: (o, t) => { tone(o, 240, t, 1.5, 'sawtooth', 0.22, 38); noise(o, t, 1.5, 0.4, 2400, 110, 2); },
  ascend: (o, t) => { [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => tone(o, f, t + i * 0.07, i === 4 ? 1.1 : 0.3, 'sine', 0.42));
    tone(o, 2093, t + 0.35, 0.9, 'triangle', 0.08); },
  // dashboard only: soft tap for every chat message (not offered for stream sounds)
  ping: (o, t) => { tone(o, 1175, t, 0.12, 'sine', 0.45); tone(o, 1760, t + 0.05, 0.16, 'sine', 0.22); },
  blip: (o, t) => { tone(o, 660, t, 0.08, 'square', 0.4); tone(o, 990, t + 0.08, 0.14, 'square', 0.4); },
};
export const BUILTIN_SOUNDS = Object.keys(SYNTHS);

/** Browsers block audio until the page was clicked (or autoplay is allowed for it). */
export const audioReady = () => ctx?.state === 'running';
export async function unlockAudio() {
  // resume() can stay pending until a click, so don't wait for it forever
  await Promise.race([ac().resume().catch(() => {}), new Promise(r => setTimeout(r, 300))]);
  return audioReady();
}

export function playSound(name, volume = 0.8) {
  if (!name) return;
  if (name.startsWith('file:')) {
    const a = new Audio('/sounds/' + encodeURIComponent(name.slice(5)));
    a.volume = Math.max(0, Math.min(1, volume));
    a.play().catch(err => console.warn('sound blocked', err));
    return;
  }
  const synth = SYNTHS[name]; if (!synth) return;
  const c = ac(); if (c.state === 'suspended') c.resume();
  const out = c.createGain(); out.gain.value = Math.max(0, Math.min(1, volume)); out.connect(output());
  synth(out, c.currentTime + 0.02);
}

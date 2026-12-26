import { broadcast } from './live.js';
import { getSettings, type SoundEvent } from './settings.js';

/** Play a configured stream sound in OBS (the "Void overlay" source). `force` plays it even when switched off (Setup page test). */
export function playSound(event: SoundEvent, force = false): void {
  const s = getSettings();
  const cfg = s.sounds[event];
  if (!cfg || (!cfg.enabled && !force)) return;
  broadcast({ t: 'sound', sound: cfg.sound, volume: cfg.volume * s.masterVolume }, ['overlay']);
}

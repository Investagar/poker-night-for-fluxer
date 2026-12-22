/** Original synthesized table cues: no assets, no dependencies, nothing before a user gesture. */

type Cue = 'card-slide' | 'card-flip' | 'fold' | 'chips' | 'turn' | 'result' | 'click';

const STORAGE_KEY = 'pokerbot-sound';
export const MENU_SOUND_KEY = 'pokerbot-menu-sound';
let context: AudioContext | null = null;
const SOUND_LEVEL = 0.5;
let master: GainNode | null = null;
let noise: AudioBuffer | null = null;
let enabled = readStored(STORAGE_KEY);
let menuEnabled = readStored(MENU_SOUND_KEY);

function readStored(key: string): boolean {
  try {
    return localStorage.getItem(key) !== '0';
  } catch {
    return true;
  }
}

/** Re-reads the stored choice; storage events call this to stay multi-tab honest. */
export function refreshSounds(): void {
  enabled = readStored(STORAGE_KEY);
  syncGain();
}

export function soundsOn(): boolean {
  return enabled;
}

export function setSounds(on: boolean): void {
  enabled = on;
  syncGain();
  writeStored(STORAGE_KEY, on);
}

export function menuSoundsOn(): boolean {
  return menuEnabled;
}

export function setMenuSounds(on: boolean): void {
  menuEnabled = on;
  writeStored(MENU_SOUND_KEY, on);
}

function writeStored(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    // Private modes keep the session choice only.
  }
}

function syncGain(): void {
  if (master && context) master.gain.setTargetAtTime(enabled ? SOUND_LEVEL : 0, context.currentTime, 0.008);
}

function ensure(): boolean {
  if (!enabled) return false;
  if (!context) {
    try {
      context = new AudioContext();
      master = context.createGain();
      master.gain.value = SOUND_LEVEL;
      master.connect(context.destination);
      const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * 0.12), context.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
      noise = buffer;
    } catch {
      return false;
    }
  }
  if (context.state === 'suspended') void context.resume();
  return context.state === 'running';
}

// Browsers only unlock audio after a gesture; a persistent listener resumes the context for later cues.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === MENU_SOUND_KEY || event.key === null) menuEnabled = readStored(MENU_SOUND_KEY);
  });
  const wake = () => {
    if (context?.state === 'suspended') void context.resume();
  };
  window.addEventListener('pointerdown', wake, { passive: true });
  window.addEventListener('keydown', wake, { passive: true });
}

function tone(at: number, freq: number, seconds: number, type: OscillatorType, gainValue: number, glide?: number): void {
  const osc = context!.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  if (glide !== undefined) osc.frequency.exponentialRampToValueAtTime(glide, at + seconds);
  const gain = context!.createGain();
  gain.gain.setValueAtTime(gainValue, at);
  gain.gain.exponentialRampToValueAtTime(0.001, at + seconds);
  osc.connect(gain).connect(master!);
  osc.start(at);
  osc.stop(at + seconds + 0.02);
}

function flick(at: number, gainValue: number, freq: number, seconds: number, endFreq = freq, attack = 0): void {
  const source = context!.createBufferSource();
  source.buffer = noise!;
  const filter = context!.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.setValueAtTime(freq, at);
  if (endFreq !== freq) filter.frequency.exponentialRampToValueAtTime(endFreq, at + seconds);
  filter.Q.value = 1.4;
  const gain = context!.createGain();
  gain.gain.setValueAtTime(attack ? 0 : gainValue, at);
  if (attack) gain.gain.linearRampToValueAtTime(gainValue, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.001, at + seconds);
  source.connect(filter).connect(gain).connect(master!);
  source.start(at);
  source.stop(at + seconds);
}

/** Fire-and-forget cue; silently ignored while muted, before interaction, or without WebAudio. */
export function play(cue: Cue, delayMs = 0): void {
  if (!ensure() || (cue === 'click' && !menuEnabled)) return;
  const at = context!.currentTime + 0.01 + delayMs / 1000;
  switch (cue) {
    case 'card-slide':
      flick(at, 0.058, 2200, 0.073, 950);
      tone(at + 0.052, 210, 0.044, 'sine', 0.023, 120);
      break;
    case 'card-flip':
      flick(at, 0.11, 1700, 0.048, 3600);
      flick(at + 0.045, 0.045, 850, 0.055, 510);
      break;
    case 'fold':
      flick(at, 0.062, 1850, 0.094, 650);
      tone(at + 0.055, 160, 0.05, 'sine', 0.031, 100);
      break;
    case 'click':
      // A soft contact sound, not another pitched cue competing with the turn alert.
      flick(at, 0.075, 900, 0.028, 650, 0.003);
      break;
    case 'chips':
      tone(at, 900, 0.04, 'triangle', 0.09);
      tone(at + 0.055, 1250, 0.05, 'triangle', 0.09);
      flick(at + 0.02, 0.04, 2600, 0.09);
      break;
    case 'turn':
      tone(at, 660, 0.1, 'sine', 0.13);
      tone(at + 0.13, 990, 0.14, 'sine', 0.13);
      break;
    case 'result':
      tone(at, 523.25, 0.16, 'sine', 0.06);
      tone(at + 0.09, 659.25, 0.18, 'sine', 0.05);
      tone(at + 0.18, 783.99, 0.22, 'sine', 0.04);
      break;
    default: {
      const exhaustive: never = cue;
      return exhaustive;
    }
  }
}

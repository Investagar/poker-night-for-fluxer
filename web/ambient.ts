/** Per-device ambient scene background effects; defaults on and survives reloads. */

const STORAGE_KEY = 'pokerbot-ambient-motion';

export function ambientMotion(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setAmbientMotion(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
  } catch {
    // Private modes keep the session choice only.
  }
}

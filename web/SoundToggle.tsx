import { useEffect, useState } from 'react';
import { play, refreshSounds, setSounds, soundsOn } from './sounds.ts';

/** Persistent, discoverable audio control for the table toolbar. */
export function SoundToggle() {
  const [on, setOn] = useState(soundsOn);
  // Another tab may flip the setting; storage events re-read it so every tab stays honest.
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === 'pokerbot-sound') {
        refreshSounds();
        setOn(soundsOn());
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  return (
    <button
      type="button"
      className="sound-toggle"
      aria-label="Table sounds"
      aria-pressed={on}
      title="Mute or unmute all table sounds"
      onClick={() => {
        const next = !on;
        setSounds(next);
        setOn(next);
        if (next) play('click');
      }}
    >
      <svg className="sound-icon" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <path d="M1 5h2.4L7 2v10L3.4 9H1z" fill="currentColor" />
        {on
          ? <path d="M9.2 4.4a3.7 3.7 0 0 1 0 5.2M10.9 2.6a6.1 6.1 0 0 1 0 8.8" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />
          : <path d="M9.4 5.6l3.2 3.2M12.6 5.6l-3.2 3.2" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" />}
      </svg>
      Sounds <span className="sound-state">{on ? 'on' : 'off'}</span>
    </button>
  );
}

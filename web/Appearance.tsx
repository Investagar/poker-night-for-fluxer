import { AVATAR_HATS, TABLE_ROOMS, type AppearanceCommand, type AvatarHat, type TableRoom } from '../server/protocol.ts';
import { HAT_LABELS, HatArt } from './HatArt.tsx';

const ROOM_LABELS: Record<TableRoom, string> = {
  'after-hours': 'After Hours',
  'winter-lodge': 'Winter Lodge',
  moonbase: 'Moonbase',
};

export function AppearancePanel({ room, hat, onChange, unavailable }: {
  room: TableRoom;
  hat: AvatarHat;
  onChange?: (command: AppearanceCommand) => void;
  unavailable: string;
}) {
  return (
    <>
      {!onChange && <p className="appearance-unavailable" role="status">{unavailable}</p>}
      <fieldset className="appearance-group" disabled={!onChange}>
        <legend>Table theme</legend>
        <p>Everyone at the table sees this room.</p>
        <div className="room-options">
          {TABLE_ROOMS.map((id) => (
            <label className="room-option" key={id}>
              <input type="radio" name="table-room" checked={room === id}
                onChange={() => onChange?.({ type: 'set-room', room: id })} />
              <span className="room-preview" data-room={id} aria-hidden="true" />
              <span>{ROOM_LABELS[id]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="appearance-group" disabled={!onChange}>
        <legend>Your hat</legend>
        <p>Everyone at the table can see what you wear.</p>
        <div className="hat-options">
          {AVATAR_HATS.map((option) => (
            <button type="button" className="hat-option" key={option} aria-pressed={hat === option}
              onClick={() => { if (hat !== option) onChange?.({ type: 'set-hat', hat: option }); }}>
              <span className="hat-preview" aria-hidden="true"><HatArt hat={option} /></span>
              <span>{HAT_LABELS[option]}</span>
            </button>
          ))}
        </div>
      </fieldset>
    </>
  );
}

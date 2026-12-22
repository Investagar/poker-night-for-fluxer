import type { AvatarHat } from '../server/protocol.ts';

export const HAT_LABELS: Record<AvatarHat, string> = {
  none: 'No hat', duck: 'Rubber duck', wizard: 'Wizard', santa: 'Santa', cowboy: 'Cowboy',
};

export function HatArt({ hat }: { hat: AvatarHat }) {
  let art;
  switch (hat) {
    case 'none': return null;
    case 'duck':
      art = <>
        <path d="M5 22c3 0 5-1 8-3 1-2 2-6 9-6 4 0 5 2 8 3 2-6 6-9 12-9 7 0 12 5 12 10s-3 9-8 11c-11 6-21 6-31 4C8 31 5 28 5 22Z" fill="#ffca4b" stroke="#754324" strokeWidth="1.6" />
        <path d="M8 26c13 4 25 3 40-2-3 6-14 8-24 8-6 0-13-1-16-6Z" fill="#eb9239" />
        <path d="M52 16c3-2 6-2 9 0l-1 4-9 1Z" fill="#f67749" stroke="#754324" strokeWidth="1.2" />
        <path d="M37 13c2-2 5-3 8-2" fill="none" stroke="#fff2a8" strokeWidth="2.5" strokeLinecap="round" />
        <circle cx="47" cy="16" r="1.7" fill="#352435" />
        <path d="M16 22c4 4 11 5 17 2" fill="none" stroke="#f3a233" strokeWidth="2" strokeLinecap="round" />
      </>;
      break;
    case 'wizard':
      art = <>
        <path d="M14 24 25 7l18-5-8 9 10 14 9 3-1 3-18 2-25-4-3-3Z" fill="#7660ca" stroke="#35235f" strokeWidth="1.8" />
        <path d="M31 9 41 4l-6 7 10 14-12-2-7-4Z" fill="#514195" />
        <path d="M15 22c10 4 19 5 30 2l1 4-12 2-20-4Z" fill="#3d316a" />
        <path d="M25 13c-4 2-4 7 1 8-2-2-2-5-1-8Z" fill="#ffe59d" />
        <path d="M31 24h6v4h-6z" fill="none" stroke="#f6cd76" strokeWidth="1.2" />
        <path d="m19 19 1 3 2 1-2 1-1 2-1-2-2-1 2-1Z" fill="#ffe59d" />
      </>;
      break;
    case 'santa':
      art = <>
        <path d="M11 25c1-7 9-17 17-21 9-5 19 0 21 5 3 5 3 10 4 13l-7 2-7-11-2 13Z" fill="#da4d5e" stroke="#742b4b" strokeWidth="1.6" />
        <path d="M15 20c7-8 15-15 24-14-5 2-8 6-9 13Z" fill="#f67a79" />
        <path d="M9 24c3-3 19-4 30 0l1 6c-8 4-26 4-33-1Z" fill="#fff2db" stroke="#9f777c" strokeWidth="1.1" />
        <circle cx="52" cy="22" r="6.5" fill="#fff2db" stroke="#9f777c" strokeWidth="1.1" />
        <path d="M11 28c7 3 18 3 25 0" fill="none" stroke="#d9c4bb" strokeWidth="1.2" strokeLinecap="round" />
      </>;
      break;
    case 'cowboy':
      art = <>
        <path d="M7 18c-1 6 5 7 10 7l5-15c3-7 10-4 13-2 4-3 10-4 13 3l3 12c6 0 10-3 10-7 4 10-4 14-20 16-16 2-42-3-34-14Z" fill="#dca165" stroke="#634134" strokeWidth="1.6" />
        <path d="M8 22c10 7 33 10 50 0-1 7-20 11-36 8-6-1-13-4-14-8Z" fill="#b46c4b" />
        <path d="M19 20c9 4 21 4 30 0l1 5c-9 4-23 4-33-1Z" fill="#78454c" />
        <path d="M25 11c2-3 6-2 9 0" fill="none" stroke="#fbd296" strokeWidth="2" strokeLinecap="round" />
        <path d="m34 23 2-2 2 2-2 2Z" fill="#ffe29b" />
      </>;
      break;
    default: {
      const exhaustive: never = hat;
      return exhaustive;
    }
  }
  return <svg className="hat-art" viewBox="0 0 64 36" aria-hidden="true">{art}</svg>;
}

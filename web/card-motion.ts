import type { Snapshot } from '../server/protocol.ts';
import { play } from './sounds.ts';

const SLIDE_MS = 340;
const FLIP_MS = 460;
const DEAL_STEP_MS = 36;
const BOARD_BEATS = [0, 140, 280, 590, 820];
const GLIDE = 'cubic-bezier(0.16, 0.72, 0.26, 1)';

type CardMotion = 'deal' | 'flip' | 'board-shift' | 'fold' | 'rank';

function animate(element: Element, name: CardMotion, frames: Keyframe[], duration: number, delay = 0, easing = GLIDE) {
  return element.animate(frames, { id: `poker-${name}`, duration, delay, easing, fill: 'backwards' });
}

/** Liang–Barsky segment/rectangle check, padded so cards never skim across table text. */
function segmentHitsRect(
  from: { x: number; y: number }, to: { x: number; y: number },
  rect: { left: number; top: number; right: number; bottom: number }, pad: number,
): boolean {
  const left = rect.left - pad;
  const right = rect.right + pad;
  const top = rect.top - pad;
  const bottom = rect.bottom + pad;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let near = 0;
  let far = 1;
  for (const [p, q] of [
    [-dx, from.x - left], [dx, right - from.x],
    [-dy, from.y - top], [dy, bottom - from.y],
  ] as const) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > far) return false;
      if (t > near) near = t;
    } else {
      if (t < near) return false;
      if (t < far) far = t;
    }
  }
  return near <= far;
}

function flip(card: Element, delay: number, lift: number, hideBefore = false, flat = false) {
  if (flat) {
    return animate(card, 'flip', [
      { transform: 'perspective(520px) rotateY(180deg)' },
      { transform: 'perspective(520px) rotateY(90deg)', offset: 0.5 },
      { transform: 'perspective(520px) rotateY(0deg)' },
    ], FLIP_MS, delay, 'cubic-bezier(0.24, 0.62, 0.28, 1)');
  }
  animate(card, 'flip', [
    { transform: `perspective(320px) translateY(${lift}px) rotateY(180deg)`, visibility: hideBefore ? 'hidden' : 'visible' },
    { transform: `perspective(320px) translateY(${lift * 0.62}px) rotateY(180deg)`, visibility: 'visible', offset: 0.16 },
    { transform: `perspective(320px) translateY(${lift * 0.35}px) rotateY(90deg)`, offset: 0.46 },
    { transform: 'perspective(320px) translateY(0) rotateY(0deg)' },
  ], FLIP_MS, delay, 'cubic-bezier(0.36, 0.05, 0.22, 1)');
}

function deal(surface: HTMLElement, hand: NonNullable<Snapshot['hand']>, snapshot: Snapshot) {
  const button = surface.querySelector(`[data-seat="${hand.dealer}"]`)!;
  const felt = surface.querySelector('.table-arena')!.getBoundingClientRect();
  const centerBox = surface.querySelector('.table-center')?.getBoundingClientRect() ?? null;
  const feltCenter = { x: felt.left + felt.width / 2, y: felt.top + felt.height / 2 };
  const buttonBox = button.getBoundingClientRect();
  // Start just inside the dealer, not on top of the player's portrait.
  const dealFrom = {
    x: (buttonBox.left + buttonBox.width / 2) * 0.78 + feltCenter.x * 0.22,
    y: (buttonBox.top + buttonBox.height / 2) * 0.78 + feltCenter.y * 0.22,
  };
  const localTravel = Math.max(10, Math.min(24, felt.width * 0.02));
  const hands: { seat: number; cards: { card: Element; round: number; x: number; y: number; local: boolean }[] }[] = [];
  for (let step = 1; step <= snapshot.seats.length; step += 1) {
    const seat = (hand.dealer + step - 1) % snapshot.seats.length + 1;
    if (!snapshot.seats[seat - 1]?.hand) continue;
    const cards = Array.from(surface.querySelectorAll(`[data-seat="${seat}"] .seat-cards > .card-back`), (card, index) => {
      const box = card.getBoundingClientRect();
      const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      // On narrow layouts or long cross-table flights, deal locally from the seat's outer edge
      // so cards never cross the board, your hand, turn text, or action buttons.
      const local = centerBox !== null && segmentHitsRect(dealFrom, center, centerBox, 14);
      if (local) {
        const dx = center.x - feltCenter.x;
        const dy = center.y - feltCenter.y;
        const length = Math.hypot(dx, dy) || 1;
        return { card, round: index, x: (dx / length) * localTravel, y: (dy / length) * localTravel, local: true };
      }
      return { card, round: index, x: dealFrom.x - center.x, y: dealFrom.y - center.y, local: false };
    });
    hands.push({ seat, cards });
  }
  const own = surface.querySelectorAll('.hole-cards > .card');
  const yourOrder = hands.findIndex(({ seat }) => seat === snapshot.you.seat);
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < hands.length; i += 1) {
      const { card, x, y, local } = hands[i].cards[round];
      const delay = (round * hands.length + i) * DEAL_STEP_MS;
      const direction = round ? 10 : -10;
      const duration = local ? SLIDE_MS * 0.84 : SLIDE_MS;
      if (local) {
        animate(card, 'deal', [
          { transform: `translate(${x}px, ${y}px) rotate(${direction}deg) scale(0.82)`, opacity: 0 },
          { opacity: 1, offset: 0.35 },
          { transform: 'none', opacity: 1 },
        ], duration, delay);
      } else {
        animate(card, 'deal', [
          { transform: `translate(${x}px, ${y}px) rotate(${round ? 14 : -14}deg) scale(0.78)`, opacity: 0 },
          { opacity: 1, offset: 0.24 },
          { transform: 'none', opacity: 1 },
        ], duration, delay);
      }
      play('card-slide', delay + duration * 0.54);
    }
    if (yourOrder >= 0) {
      const delay = (round * hands.length + yourOrder) * DEAL_STEP_MS + SLIDE_MS - 60;
      // Lift upward so the flip never dips over the betting controls sitting under the board.
      flip(own[round], delay, -16);
    }
  }
}

function remainingFlips(cards: NodeListOf<HTMLElement>, until: number): number {
  let remaining = 0;
  for (let i = 0; i < until; i += 1) {
    const running = cards[i].getAnimations().find(({ id }) => id === 'poker-flip');
    const current = running?.currentTime;
    const end = running?.effect?.getComputedTiming().endTime;
    if (typeof current === 'number' && typeof end === 'number') remaining = Math.max(remaining, end - current);
  }
  return remaining;
}

function revealBoard(surface: HTMLElement, countBefore: number): number {
  const row = surface.querySelector<HTMLElement>('.community-cards')!;
  const cards = row.querySelectorAll<HTMLElement>('.card');
  const tail = remainingFlips(cards, countBefore);
  const delay = tail > 0 && countBefore !== cards.length ? tail + 90 : tail;
  if (cards.length === countBefore) return delay;

  if (countBefore > 0) {
    const styles = getComputedStyle(row);
    const carried = parseFloat(styles.translate) || 0;
    const step = cards[0].offsetWidth + parseFloat(styles.columnGap);
    row.getAnimations().find(({ id }) => id === 'poker-board-shift')?.cancel();
    animate(row, 'board-shift', [{ translate: `${carried + step * (cards.length - countBefore) / 2}px` }, { translate: '0px' }], 250);
  }

  for (let i = countBefore; i < cards.length; i += 1) {
    const start = delay + BOARD_BEATS[i] - BOARD_BEATS[countBefore];
    flip(cards[i], start, -18, true);
    play('card-flip', start + FLIP_MS * 0.45);
  }
  return delay + BOARD_BEATS[cards.length - 1] - BOARD_BEATS[countBefore] + FLIP_MS;
}

/** Present only new public events. The caller skips initial and reconnected snapshots. */
export function animateCards(surface: HTMLElement, previous: Snapshot, next: Snapshot): void {
  const id = next.hand?.id ?? next.last?.id;
  if (id === undefined) return;
  const sameHand = id === (previous.hand?.id ?? previous.last?.id);
  const boardBefore = sameHand ? (previous.hand?.board ?? previous.last?.board)?.length ?? 0 : 0;
  const boardSize = (next.hand?.board ?? next.last?.board)?.length ?? 0;
  const shown = next.hand ? undefined : next.last?.shown;
  const shownBefore = previous.last?.id === id ? previous.last.shown.length : 0;
  const opening = next.hand?.id !== previous.hand?.id ? next.hand : null;
  const action = next.actions.at(-1);
  const folded = action?.action === 'fold' && action.id !== previous.actions.at(-1)?.id ? action.seat : null;
  if (!opening && boardSize === boardBefore && (shown?.length ?? 0) === shownBefore && folded === null) return;

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    if (opening) play('card-slide');
    if (boardSize > boardBefore || (shown?.length ?? 0) > shownBefore) play('card-flip');
    if (folded !== null) play('fold');
    return;
  }

  if (opening) deal(surface, opening, next);
  if (folded !== null) {
    const cards = surface.querySelectorAll(`[data-seat="${folded}"] .seat-cards > .card-back`);
    cards.forEach((card, index) => {
      card.getAnimations().find(({ id }) => id === 'poker-deal')?.cancel();
      animate(card, 'fold', [
        { transform: `translateX(${index ? 4 : -4}px) rotate(${index ? 11 : -11}deg)` },
        { transform: 'none' },
      ], 250);
    });
    play('fold', 45);
  }

  const newShow = shown && shown.length > shownBefore;
  const boardEnd = boardSize > 0 && (boardSize > boardBefore || newShow) ? revealBoard(surface, boardBefore) : 0;
  if (!newShow) return;
  const delay = boardEnd > 0 ? boardEnd + 100 : 0;
  for (let i = shownBefore; i < shown.length; i += 1) {
    const group = surface.querySelector(`.showdown-tray [data-shown-seat="${shown[i].seat}"]`);
    if (!group) continue;
    const beat = delay + (i - shownBefore) * 145;
    // The pair turns over as one packet, flush on the felt.
    group.querySelectorAll('.card').forEach((card) => flip(card, beat, 0, false, true));
    animate(group.querySelector('.hand-rank')!, 'rank', [{ opacity: 0 }, { opacity: 1 }], 170, beat + FLIP_MS * 0.7);
    play('card-flip', beat + FLIP_MS * 0.44);
  }
  const outcome = surface.querySelector('.board-result');
  if (outcome && boardEnd && next.last?.showdown) {
    animate(outcome, 'rank', [{ opacity: 0 }, { opacity: 1 }], 160, delay + FLIP_MS * 0.6);
  }
}

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { CHIP_COLORS, chipDenominations } from '../server/protocol.ts';
import type { AppearanceCommand, AvatarHat, CardName, ChipColor, SeatView, Snapshot, TableAction } from '../server/protocol.ts';
import { formatAmount } from './amounts.ts';
import { describeCard, describeVisibleHand, SUIT_CHAR } from './cards.ts';
import { AppearancePanel } from './Appearance.tsx';
import { animateCards } from './card-motion.ts';
import { HAT_LABELS, HatArt } from './HatArt.tsx';
import { MENU_SOUND_KEY, menuSoundsOn, play, setMenuSounds } from './sounds.ts';
import { SoundToggle } from './SoundToggle.tsx';
import { ambientMotion, setAmbientMotion } from './ambient.ts';
import './table.css';

export function Avatar({ name, src }: { name: string; src: string | null }) {
  return (
    <span className="avatar" aria-hidden="true">
      {src ? <img src={src} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.hidden = true; }} /> : null}
      <span>{Array.from(name)[0]?.toUpperCase() ?? '?'}</span>
    </span>
  );
}

function TablePortrait({ name, src, hat }: { name: string; src: string | null; hat: AvatarHat }) {
  return (
    <span className="table-portrait" data-hat={hat} aria-hidden="true">
      <Avatar name={name} src={src} />
      <HatArt hat={hat} />
    </span>
  );
}

/** Pip positions in percent of the face's inner area; court cards use a framed letter instead. */
const CARD_PIPS: Record<string, readonly (readonly [number, number])[]> = {
  '2': [[50, 22], [50, 78]],
  '3': [[50, 18], [50, 50], [50, 82]],
  '4': [[33, 22], [67, 22], [33, 78], [67, 78]],
  '5': [[33, 22], [67, 22], [50, 50], [33, 78], [67, 78]],
  '6': [[33, 18], [67, 18], [33, 50], [67, 50], [33, 82], [67, 82]],
  '7': [[33, 18], [67, 18], [50, 34], [33, 50], [67, 50], [33, 82], [67, 82]],
  '8': [[33, 18], [67, 18], [50, 34], [33, 50], [67, 50], [50, 66], [33, 82], [67, 82]],
  '9': [[33, 15], [67, 15], [33, 39], [67, 39], [50, 50], [33, 61], [67, 61], [33, 85], [67, 85]],
  '10': [[33, 15], [67, 15], [50, 28], [33, 39], [67, 39], [33, 61], [67, 61], [50, 72], [33, 85], [67, 85]],
};
const CARD_COURT: Record<string, true> = { J: true, Q: true, K: true };

/** One playing card: corner indices over a pip layout, with a real back face for flips. */
export function Card({ card, twoSided = false }: { card: CardName; twoSided?: boolean }) {
  const rank = card.slice(0, -1);
  const label = rank === 'T' ? '10' : rank;
  const suitKey = card.slice(-1);
  const suit = SUIT_CHAR[suitKey] ?? suitKey;
  const red = suitKey === 'd' || suitKey === 'h';
  const pips = CARD_PIPS[label];
  const court = CARD_COURT[label] === true;
  return (
    <li className={`card${red ? ' red' : ''}${twoSided ? ' two-sided' : ''}${label === 'A' ? ' is-ace' : ''}`} data-rank={label}>
      <span className="card-face" aria-hidden="true">
        <span className="card-index card-index-start"><b>{label}</b><i>{suit}</i></span>
        {court ? (
          <span className="card-court"><b>{label}</b><i>{suit}</i></span>
        ) : (
          <>
            {pips && (
              <span className="card-pips">
                {pips.map(([x, y], index) => (
                  <i key={index} style={{ ['--x' as string]: `${x}%`, ['--y' as string]: `${y}%` }}>{suit}</i>
                ))}
              </span>
            )}
            <span className="card-center"><i>{suit}</i></span>
          </>
        )}
        <span className="card-index card-index-end"><b>{label}</b><i>{suit}</i></span>
      </span>
      {twoSided && <span className="card-back" aria-hidden="true" />}
      <span className="visually-hidden">{describeCard(card)}</span>
    </li>
  );
}

function turnSecondsLeft(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

type ChipValue = { color: ChipColor; value: number };

type ChipRow = { color: ChipColor; count: number };

/** Break an amount into denomination counts shared by the pot summary and on-felt bet stacks. */
function chipRows(amount: number, values: ChipValue[]): ChipRow[] {
  const rows: ChipRow[] = [];
  let rest = amount;
  for (const { color, value } of values) {
    const count = Math.floor(rest / value);
    if (!count) continue;
    rest -= count * value;
    rows.push({ color, count });
    if (!rest) break;
  }
  return rows;
}

function chipDescription(amount: number, rows: ChipRow[]): string {
  return `${amount.toLocaleString()} ${amount === 1 ? 'chip' : 'chips'}: ${rows.map(({ color, count }) => `${count.toLocaleString()} ${color}`).join(', ')}`;
}

/** A physical pile of stacked chips for the pot and each player's current street bet. */
function ChipStackPile({ amount, values, className, maxDiscs = 5 }: {
  amount: number;
  values: ChipValue[];
  className: string;
  maxDiscs?: number;
}) {
  const rows = chipRows(amount, values);
  const description = chipDescription(amount, rows);
  return (
    <span className={`chip-stack-pile ${className}`} role="img" aria-label={description} title={description}>
      {rows.map(({ color, count }) => (
        <span key={color} className={`chip-stack-col ${color}`} aria-hidden="true">
          {Array.from({ length: Math.min(count, maxDiscs) }, (_, index) => (
            <span key={index} className={`chip-disc ${color}`} style={{ zIndex: index + 1, ['--i' as string]: index }} />
          ))}
        </span>
      ))}
    </span>
  );
}

/** Countdown to the server-clock turn deadline. */
function TurnTimer({ deadline, clockOffset }: { deadline: number; clockOffset: RefObject<number> }) {
  const [now, setNow] = useState(() => Date.now() + clockOffset.current);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now() + clockOffset.current), 250);
    return () => clearInterval(interval);
  }, [deadline, clockOffset]);
  const seconds = turnSecondsLeft(deadline, now);
  return <span className={`turn-timer${seconds <= 5 ? ' timer-low' : ''}`} role="timer" aria-label={`${seconds} seconds to act`}>{seconds}s</span>;
}

const ACTION_WORD: Record<TableAction['action'], string> = {
  fold: 'Folded', check: 'Checked', call: 'Called', bet: 'Bet', raise: 'Raised', allin: 'All-in',
};

/** Visible action wording shared by the seat notice and the on-felt bet label. */
function ActionBody({ entry, format, fallback }: { entry?: TableAction; format: (amount: number) => string; fallback?: number }) {
  if (!entry) return fallback !== undefined ? <>Bet {format(fallback)}</> : null;
  const amount = entry.action === 'bet' || entry.action === 'raise' || entry.action === 'call' ? entry.amount : entry.spent;
  return (
    <>
      {ACTION_WORD[entry.action]}
      {amount !== null && amount > 0 && (
        <>
          {' '}
          <span className="notice-amount">{entry.action === 'raise' ? `to ${format(amount)}` : format(amount)}</span>
        </>
      )}
    </>
  );
}

function seatNotice(entry: TableAction | undefined, format: (amount: number) => string): ReactNode {
  if (!entry) return null;
  return (
    <span className={`seat-notice notice-${entry.action}${entry.action === 'fold' ? ' notice-folded' : ''}`}>
      <ActionBody entry={entry} format={format} />
    </span>
  );
}

function Seat({ seat, number, position, viewer, hostId, dealer, hand, values, action, onEditStack, resultBacks, format, unit, clock, winner = false }: {
  seat: SeatView | null;
  number: number;
  position: number;
  viewer: boolean;
  hostId: string;
  dealer: number | null;
  hand: Snapshot['hand'];
  values: ChipValue[];
  action?: TableAction;
  clock?: ReactNode;
  onEditStack?: (userId: string) => void;
  resultBacks: 'down' | 'folded' | null;
  format: (amount: number) => string;
  unit: string;
  winner?: boolean;
}) {
  if (!seat) {
    return <li className="seat empty" data-position={position}>
      <span aria-hidden="true">·</span><span className="visually-hidden">Seat {number}, open</span>
    </li>;
  }
  const isDealer = dealer === number;
  const blind = hand?.smallBlind === number ? 'SB' : hand?.bigBlind === number ? 'BB' : null;
  const acting = hand?.deadline != null && hand.toAct === number;
  const folded = seat.hand?.folded ?? resultBacks === 'folded';
  const state = !seat.connected ? 'Offline' : seat.away ? 'Away' : folded ? 'Folded' : seat.hand?.allIn ? 'All-in' : null;
  const bet = seat.hand && !seat.hand.folded ? seat.hand.bet : 0;
  const master = seat.userId === hostId;
  const name = onEditStack
    ? <button type="button" className="seat-name is-button" onClick={() => onEditStack(seat.userId)}
      title={`Adjust ${seat.name}'s stack`}>{seat.name}</button>
    : <span className="seat-name" title={seat.name}>{seat.name}</span>;
  return (
    <li className={`seat${viewer ? ' you' : ''}${acting ? ' to-act' : ''}${folded ? ' folded' : ''}${winner ? ' winner' : ''}`} data-position={position} data-seat={number}>
      <span className="visually-hidden">Seat {number}{master ? ', table master' : ''}{acting ? ', acting' : ''}{winner ? ', winner' : ''}
        {seat.hat !== 'none' ? `, wearing ${HAT_LABELS[seat.hat]}` : ''}</span>
      {winner && <span className="seat-winner-tag" aria-hidden="true">Winner</span>}
      {master && <abbr className="master-badge" title="Table master">TM</abbr>}
      <div className="seat-player">
        <TablePortrait name={seat.name} src={seat.avatar} hat={seat.hat} />
        <div className="seat-info">
          {name}
          <div className="seat-balance">
            <strong className="seat-stack" title={format(seat.stack)}>{format(seat.stack)}{unit && <span className="visually-hidden"> {unit}</span>}</strong>
          </div>
          {viewer && <span className="visually-hidden">You</span>}
        </div>
      </div>
      {(isDealer || blind) && <div className="seat-badges">
        {isDealer && <abbr title="Dealer">D</abbr>}
        {blind && <abbr title={blind === 'SB' ? 'Small blind' : 'Big blind'}>{blind}</abbr>}
      </div>}
      {seat.pendingAdjustment !== null && <span className="seat-pending-adjustment" title="A stack correction is waiting to apply between hands">±</span>}
      {state && <div className="seat-meta"><span>{state}</span></div>}
      {clock}
      {(seat.hand || resultBacks) &&
        <span className="seat-cards" aria-hidden="true"><span className="card-back" /><span className="card-back" /></span>
      }
      {bet <= 0 && seatNotice(action, format)}
      {bet > 0 && (
        <span className="table-bet-stack" data-seat={number} data-position={position}>
          <ChipStackPile amount={bet} values={values} className="table-bet-chips" />
          <span className={`table-bet-label${action ? ` notice-${action.action}` : ''}`}>
            <ActionBody entry={action} format={format} fallback={bet} />
          </span>
        </span>
      )}
    </li>
  );
}

type HandPots = NonNullable<Snapshot['hand']>['pots'];

/** Live side-pot breakdown; hidden while everything sits in one pot. */
function SidePots({ pots, format }: { pots: HandPots; format: (amount: number) => string }) {
  if (pots.length < 2) return null;
  return (
    <ul className="side-pots" aria-label="Side pots">
      {pots.map((pot, index) => (
        <li key={index}><span className="side-pot-label">{index === 0 ? 'Main' : `Side ${index}`}</span> {format(pot.amount)}</li>
      ))}
    </ul>
  );
}

type LastHandView = NonNullable<Snapshot['last']>;
const handPlayerName = (last: LastHandView, seat: number) =>
  last.players.find((player) => player.seat === seat)?.name ?? `Seat ${seat}`;
const mainPotSummary = (last: LastHandView, format: (amount: number) => string, unit: string): string => {
  const main = last.pots[0];
  const names = main?.winners.map(({ seat }) => handPlayerName(last, seat)) ?? [];
  if (!names.length) return 'Hand complete';
  const amount = main ? `${format(main.amount)}${unit ? ` ${unit}` : ''}` : '';
  const split = names.length > 1;
  return `${names.join(' & ')} ${split ? 'split' : 'wins'} ${amount}`;
};
const winnerSeatsOf = (last: LastHandView): Set<number> => {
  const seats = new Set<number>();
  for (const pot of last.pots) for (const winner of pot.winners) seats.add(winner.seat);
  return seats;
};
const resultAnnouncement = (last: LastHandView, format: (amount: number) => string, unit: string): string => {
  const parts = [
    `Hand ${last.id} complete`,
    last.showdown ? 'Showdown' : 'Won by folds',
    mainPotSummary(last, format, unit),
  ];
  if (last.pots.length > 1) parts.push(`${last.pots.length - 1} side ${last.pots.length === 2 ? 'pot' : 'pots'} resolved`);
  for (const shown of last.shown) parts.push(`${handPlayerName(last, shown.seat)} showed ${shown.label}`);
  return `${parts.join('. ')}.`;
};

/** The main result stays on the felt; the recap lists every side pot and its payouts. */
function BoardResult({ last, format, unit }: { last: LastHandView; format: (amount: number) => string; unit: string }) {
  const main = last.pots[0];
  const names = main?.winners.map(({ seat }) => handPlayerName(last, seat)) ?? [];
  const amount = main ? `${format(main.amount)}${unit ? ` ${unit}` : ''}` : '';
  return (
    <div className="board-result">
      <p className="board-street">{last.showdown ? 'Showdown' : 'Won by folds'} <span aria-hidden="true">·</span> Hand {last.id}</p>
      <strong>{names.length ? (names.length === 1 ? `${names[0]} wins ${amount}` : `${names.join(' & ')} split ${amount}`) : 'Hand complete'}</strong>
      {main && last.pots.length > 1 && <span className="result-side-pots">{last.pots.length - 1} side {last.pots.length === 2 ? 'pot' : 'pots'} resolved</span>}
    </div>
  );
}

/** Hands turned face-up at the end of a hand, winners first and read on the felt. */
function ShowdownTray({ last }: { last: LastHandView }) {
  const winners = winnerSeatsOf(last);
  const shown = [...last.shown].sort((a, b) => Number(winners.has(b.seat)) - Number(winners.has(a.seat)));
  return (
    <div className="showdown-tray" role="list" aria-label="Shown hands">
      {shown.map(({ seat, cards, label }) => {
        const won = winners.has(seat);
        return (
          <div className={`showdown-hand${won ? ' winner' : ''}`} role="listitem" key={seat} data-shown-seat={seat}>
            <span className="shown-owner">
              {won && <b className="shown-badge">Winner</b>}
              {handPlayerName(last, seat)}
            </span>
            <ul className="board shown-cards" aria-label={`Cards shown by ${handPlayerName(last, seat)}`}>
              {cards.map((card) => <Card key={card} card={card} twoSided />)}
            </ul>
            <span className="hand-rank">{label}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Visible countdown before the next deal, refilled whenever the server moves the deadline. */
function NextHandTimer({ deadline, clockOffset }: { deadline: number; clockOffset: RefObject<number> }) {
  const [now, setNow] = useState(() => Date.now() + clockOffset.current);
  const total = useRef<{ deadline: number; ms: number } | null>(null);
  if (total.current?.deadline !== deadline) {
    total.current = { deadline, ms: Math.max(1, deadline - (Date.now() + clockOffset.current)) };
  }
  useEffect(() => {
    setNow(Date.now() + clockOffset.current);
    const interval = window.setInterval(() => setNow(Date.now() + clockOffset.current), 250);
    return () => clearInterval(interval);
  }, [deadline, clockOffset]);
  const remaining = Math.max(0, deadline - now);
  const seconds = Math.ceil(remaining / 1000);
  const percent = total.current.ms > 0 ? Math.max(0, Math.min(100, (remaining / total.current.ms) * 100)) : 0;
  return (
    <div className={`next-hand${remaining > 0 ? '' : ' dealing'}`} role="timer"
      aria-label={remaining > 0 ? `Next hand in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}` : 'Dealing the next hand'}>
      <span className="next-hand-label">{remaining > 0 ? <>Next hand in <strong>{seconds}s</strong></> : 'Dealing…'}</span>
      <span className="next-hand-track" aria-hidden="true"><span className="next-hand-fill" style={{ width: `${percent}%` }} /></span>
    </div>
  );
}

export function HandResult({ last, format = (amount) => amount.toLocaleString(), unit = 'chips' }: {
  last: NonNullable<Snapshot['last']>;
  format?: (amount: number) => string;
  unit?: string;
}) {
  const titleId = useId();
  const playerName = (seat: number) => last.players.find((player) => player.seat === seat)?.name ?? `Seat ${seat}`;
  const amountText = (amount: number) => `${format(amount)}${unit ? ` ${unit}` : ''}`;
  return (
    <section className="panel result" aria-labelledby={titleId}>
      <h2 id={titleId}>Hand {last.id} result</h2>
      <p className="hint">{last.showdown ? 'Showdown' : 'Won without showdown'}</p>
      {last.board.length > 0 && (
        <ul className="board result-board" aria-label="Board">
          {last.board.map((card) => <Card key={card} card={card} />)}
        </ul>
      )}
      {last.shown.length > 0 && (
        <dl className="shown-hands">
          {last.shown.map((s) => (
            <div key={s.seat} className="shown-hand">
              <dt>{playerName(s.seat)}</dt>
              <dd>
                <ul className="board shown-cards" aria-label={`Cards shown by ${playerName(s.seat)}`}>
                  {s.cards.map((card) => <Card key={card} card={card} />)}
                </ul>
                <span className="hand-label">{s.label}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
      <table className="pots-table">
        <caption className="visually-hidden">Result pots and winners</caption>
        <thead><tr><th scope="col">Pot</th><th scope="col">Winner</th><th scope="col">Amount</th></tr></thead>
        <tbody>
          {last.pots.map((pot, index) => pot.winners.map((winner, winnerIndex) => (
            <tr key={`${index}-${winner.seat}`}>
              {winnerIndex === 0 && <th scope="row" rowSpan={pot.winners.length}>{index === 0 ? 'Main pot' : `Side pot ${index}`}</th>}
              <td>{playerName(winner.seat)}</td>
              <td>{amountText(winner.amount)}</td>
            </tr>
          )))}
        </tbody>
      </table>
      <table className="net-table">
        <caption className="visually-hidden">Net change per seat for this hand</caption>
        <thead><tr><th scope="col">Player</th><th scope="col">Net</th></tr></thead>
        <tbody>
          {[...last.net].sort((a, b) => a.seat - b.seat).map((n) => (
            <tr key={n.seat}><th scope="row">Seat {n.seat}: {playerName(n.seat)}</th><td>{`${n.amount >= 0 ? '+' : '−'}${amountText(Math.abs(n.amount))}`}</td></tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Space occupied seats evenly while keeping their clockwise order from the viewer's seat. */
function seatPositions(seats: Snapshot['seats'], viewerSeat: number, count: number): number[] {
  const positions: number[] = [];
  const used = new Set<number>();
  const seatsLength = seats.length;
  // Viewer seat 0 (spectator): anchor the rotation at seat 1 so every occupied seat keeps a valid position.
  const anchor = viewerSeat > 0 ? viewerSeat - 1 : 0;
  let rank = 0;
  for (let offset = 0; offset < seatsLength; offset += 1) {
    const index = (anchor + offset) % seatsLength;
    if (!seats[index]) continue;
    const position = Math.round(rank * seatsLength / count);
    positions[index] = position;
    used.add(position);
    rank += 1;
  }
  let open = 0;
  for (let index = 0; index < seatsLength; index += 1) {
    if (seats[index]) continue;
    while (used.has(open)) open += 1;
    positions[index] = open++;
  }
  return positions;
}

/** A seated player who is out of chips between hands; live all-ins are never "busted". */
function bustedWaiting(seat: SeatView, hand: Snapshot['hand']): boolean {
  return seat.stack === 0 && (hand === null || seat.hand === null);
}

/** Colors for the flying chip discs, drawn from the debited amount. */
function flyColors(amount: number, values: ChipValue[]): ChipColor[] {
  const colors: ChipColor[] = [];
  let rest = amount;
  for (const { color, value } of values) {
    if (rest <= 0 || colors.length >= 3) break;
    if (rest >= value) {
      colors.push(color);
      rest -= value;
    }
  }
  return colors.length ? colors : ['white'];
}

type ChipFlight = { key: string; fromX: number; fromY: number; toX: number; toY: number; colors: ChipColor[]; sweep?: boolean };

export function TableView({ snapshot, status, clockOffset, tools, setup, historyDrawer, reveal, bettingControls, onEditStack, customize, children }: {
  snapshot: Snapshot;
  status: string;
  clockOffset: RefObject<number>;
  tools: ReactNode;
  setup?: ReactNode;
  historyDrawer?: ReactNode;
  /** The winner's private Show/Hide decision, presented over the felt while it is live. */
  reveal?: ReactNode;
  /** The acting player's betting controls, placed beneath the board rather than in the bottom dock. */
  bettingControls?: ReactNode;
  /** Table-master affordance: the matching seat names become stack-edit buttons. */
  onEditStack?: (userId: string) => void;
  customize?: (command: AppearanceCommand) => void;
  children: ReactNode;
}) {
  const { seats, hand, game, you, last, actions, spectators, room } = snapshot;
  const [customizing, setCustomizing] = useState(false);
  const [recapOpen, setRecapOpen] = useState(false);
  const [ambient, setAmbient] = useState(ambientMotion);
  const [menuClicks, setMenuClicks] = useState(menuSoundsOn);
  const customizationId = useId();
  const menuClicksHelp = useId();
  const customizationButton = useRef<HTMLButtonElement>(null);
  const customizationPanel = useRef<HTMLDivElement>(null);
  const recapShell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === MENU_SOUND_KEY || event.key === null) setMenuClicks(menuSoundsOn());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useEffect(() => {
    if (!recapOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && recapShell.current?.contains(event.target)) return;
      setRecapOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setRecapOpen(false);
      recapShell.current?.querySelector('summary')?.focus({ preventScroll: true });
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', escape);
    };
  }, [recapOpen]);
  useEffect(() => {
    setRecapOpen(false);
  }, [last?.id, historyDrawer]);
  useEffect(() => {
    if (!customizing) return;
    customizationPanel.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && (customizationPanel.current?.contains(event.target)
        || customizationButton.current?.contains(event.target))) return;
      setCustomizing(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setCustomizing(false);
      customizationButton.current?.focus({ preventScroll: true });
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', escape);
    };
  }, [customizing]);
  const myHat = seats[you.seat - 1]?.hat ?? 'none';
  const values = useMemo(() => {
    const denominations = chipDenominations(snapshot.settings.bigBlind);
    return CHIP_COLORS.map((color) => ({ color, value: denominations[color] })).sort((a, b) => b.value - a.value);
  }, [snapshot.settings.bigBlind]);
  const count = seats.filter(Boolean).length;
  const positions = seatPositions(seats, you.seat, count);
  const format = (amount: number) => formatAmount(amount, snapshot.settings);
  const unit = snapshot.settings.displayUnit === 'currency' ? '' : 'chips';
  const acting = hand?.toAct == null ? null : seats[hand.toAct - 1];
  const myTurn = Boolean(you.options) && !game.paused;
  const clock = hand?.deadline != null && !game.paused
    ? <TurnTimer key={`${hand.id}:${hand.turn}:${hand.deadline}`} deadline={hand.deadline} clockOffset={clockOffset} /> : null;
  const clockInDock = !!historyDrawer;
  const handLabel = hand && you.cards.length === 2 && !seats[you.seat - 1]?.hand?.folded
    ? describeVisibleHand(you.cards, hand.board)
    : null;
  const awayNames = seats.flatMap((seat) => seat?.away && seat.stack > 0 ? [seat.name] : []);
  const waitingLabel = awayNames.length > 0 ? `Waiting for ${awayNames.join(', ')}` : 'Waiting for players';
  const statusLabel = snapshot.closed ? 'Table closed' : game.paused ? 'Dealing paused' :
    game.nextHandAt !== null ? 'Next hand soon' : game.running ? waitingLabel : game.handNo ? 'Dealing stopped' : 'Waiting to deal';
  const result = hand === null ? last : null;
  const resultWinners = result ? winnerSeatsOf(result) : new Set<number>();
  const resultSpeech = result ? resultAnnouncement(result, format, unit) : '';
  const board = hand?.board ?? result?.board;
  const boardId = hand?.id ?? result?.id;
  const notices = new Map((hand ? actions.filter((entry) => entry.street === hand.street) : []).map((entry) => [entry.seat, entry]));
  const street = hand && hand.street[0].toUpperCase() + hand.street.slice(1);

  const stage = useRef<HTMLElement>(null);
  const arena = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);

  const latest = actions.at(-1);
  const live = status === 'Live';
  const hadReveal = useRef(false);
  useEffect(() => {
    const wasOpen = hadReveal.current;
    hadReveal.current = Boolean(reveal);
    if (wasOpen && !reveal && document.activeElement === document.body) stage.current?.focus({ preventScroll: true });
  }, [reveal]);

  const previousCards = useRef<Snapshot | null>(null);
  useLayoutEffect(() => {
    const previous = previousCards.current;
    previousCards.current = live ? snapshot : null;
    if (live && previous?.tableId === snapshot.tableId && stage.current) animateCards(stage.current, previous, snapshot);
  }, [live, snapshot]);

  const soundState = useRef<{ turn: boolean; action: string | undefined } | null>(null);
  useEffect(() => {
    if (!live) {
      soundState.current = null;
      return;
    }
    const previous = soundState.current;
    const next = { turn: myTurn, action: latest?.id };
    soundState.current = next;
    if (!previous) return;
    if (!previous.turn && next.turn) play('turn');
    if (latest?.spent && next.action !== previous.action) play('chips');
  }, [live, myTurn, latest]);

  const [flights, setFlights] = useState<ChipFlight[]>([]);
  const [payouts, setPayouts] = useState<ChipFlight[]>([]);
  const previousChips = useRef<Snapshot | null>(null);
  useEffect(() => {
    const previous = previousChips.current;
    previousChips.current = live ? snapshot : null;
    const arenaEl = arena.current;
    const boardEl = boardRef.current;
    const before = previous?.hand;
    const after = snapshot.hand;
    if (!live || !arenaEl || !boardEl || !before || !after || before.id !== after.id || before.street === after.street
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const arenaBox = arenaEl.getBoundingClientRect();
    const potBox = (boardEl.querySelector('.table-pot-chips') ?? boardEl.querySelector('.board-pot') ?? boardEl).getBoundingClientRect();
    const incoming: ChipFlight[] = [];
    for (const seat of previous.seats) {
      const bet = seat?.hand?.bet ?? 0;
      if (!seat || bet <= 0) continue;
      const from = arenaEl.querySelector(`.seat[data-seat="${seat.seat}"]`)?.getBoundingClientRect();
      if (!from) continue;
      incoming.push({
        key: `sweep-${before.id}-${before.street}-${seat.seat}`, colors: flyColors(bet, values), sweep: true,
        fromX: from.left + from.width / 2 - arenaBox.left,
        fromY: from.top + from.height / 2 - arenaBox.top,
        toX: potBox.left + potBox.width / 2 - arenaBox.left,
        toY: potBox.top + potBox.height / 2 - arenaBox.top,
      });
    }
    if (incoming.length) setFlights((current) => [...current, ...incoming]);
  }, [live, snapshot, values]);

  const seenResult = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    const previous = seenResult.current;
    seenResult.current = live && result ? result.id : live ? null : undefined;
    if (!live || !result || previous === result.id || previous === undefined) return;
    play('result');
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const arenaEl = arena.current;
    const boardEl = boardRef.current;
    if (!arenaEl || !boardEl) return;
    const arenaBox = arenaEl.getBoundingClientRect();
    const fromBox = boardEl.getBoundingClientRect();
    const totals = new Map<number, number>();
    for (const pot of result.pots) for (const winner of pot.winners) {
      totals.set(winner.seat, (totals.get(winner.seat) ?? 0) + winner.amount);
    }
    const incoming: ChipFlight[] = [];
    for (const [seat, amount] of totals) {
      if (!amount) continue;
      const to = arenaEl.querySelector(`.seat[data-seat="${seat}"]`)?.getBoundingClientRect();
      if (!to) continue;
      incoming.push({
        key: `payout-${result.id}-${seat}`, colors: flyColors(amount, values),
        fromX: fromBox.left + fromBox.width / 2 - arenaBox.left,
        fromY: fromBox.top + fromBox.height / 2 - arenaBox.top,
        toX: to.left + to.width / 2 - arenaBox.left,
        toY: to.top + to.height / 2 - arenaBox.top,
      });
    }
    if (incoming.length) setPayouts((current) => [...current, ...incoming]);
  }, [live, result, values]);

  const waiting = [
    ...spectators.map((user) => ({ user, hat: 'none' as const, note: 'spectating' })),
    ...seats.flatMap((seat) => !snapshot.closed && game.handNo > 0 && seat && bustedWaiting(seat, hand)
      ? [{ user: { id: seat.userId, name: seat.name, avatar: seat.avatar }, hat: seat.hat, note: 'waiting to buy back' }]
      : []),
  ];

  return (
    <>
      <section ref={stage} className="table-stage table-room" aria-labelledby="table-label" data-room={room} data-ambient={ambient ? 'on' : 'off'} tabIndex={-1}
        onClickCapture={(event) => {
          const target = event.target instanceof Element
            ? event.target.closest('button, a.tool-button, a.link-button, summary, input[type="radio"], input[type="checkbox"]')
            : null;
          if (!target || target.closest('.action-row, .bet-editor, .sound-toggle, [data-no-menu-click]')) return;
          play('click');
        }}>
        <span className="scene-fx" aria-hidden="true" />
        <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{resultSpeech}</p>
        <div className="table-toolbar">
          <div className="table-identity">
            <div>
              <h2 id="table-label"><span className="brand-mark" aria-hidden="true">♠</span> Private table</h2>
              <p>{count}/{seats.length} seated <span aria-hidden="true">·</span> {format(snapshot.settings.smallBlind)}/{format(snapshot.settings.bigBlind)} blinds</p>
            </div>
            <button ref={customizationButton} type="button" className="tool-button customize-button"
              aria-expanded={customizing} aria-controls={customizing ? customizationId : undefined}
              onClick={() => setCustomizing(!customizing)}>
              <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="M10.5 2.5a7.5 7.5 0 1 0 0 15h1c1.3 0 1.9-1.4 1.1-2.3-.6-.8-.1-2 1-2H15c2 0 3-1.4 3-3.4a7.5 7.5 0 0 0-7.5-7.3Z" stroke="currentColor" strokeWidth="1.5" />
                <path d="M6 9h.01M9 6.4h.01m4 1h.01M6.8 13h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
              Customize
            </button>
          </div>
          <div className="table-tools" role="group" aria-label="Table tools">
            <span className={`connection-state${status === 'Live' ? ' connected' : ''}`}><span>{status}</span></span>
            <SoundToggle />
            {tools}
          </div>
        </div>
        {customizing && (
          <div ref={customizationPanel} className="appearance-panel" id={customizationId} role="dialog" aria-label="Customize table" tabIndex={-1}>
            <AppearancePanel room={room} hat={myHat} onChange={customize}
              unavailable={snapshot.closed ? 'This table is closed.' : you.seat === 0 ? 'Take a seat to change the theme or wear a hat.' :
                live ? 'Waiting for the current action to finish.' : 'Reconnect to customize the table.'} />
            <label className="customize-option">
              <input type="checkbox" checked={ambient} onChange={(event) => {
                const next = event.target.checked;
                setAmbientMotion(next);
                setAmbient(next);
              }} />
              <span>
                Ambient motion
                <small>Background effects. Follows the system “reduce motion” setting.</small>
              </span>
            </label>
            <label className="customize-option" data-no-menu-click>
              <input type="checkbox" checked={menuClicks} aria-describedby={menuClicksHelp} onChange={(event) => {
                const next = event.target.checked;
                setMenuSounds(next);
                setMenuClicks(next);
                if (next) play('click');
              }} />
              <span>
                Menu clicks
                <small id={menuClicksHelp} aria-hidden="true">Menu feedback only. Gameplay sounds are unchanged.</small>
              </span>
            </label>
          </div>
        )}
        {waiting.length > 0 && (
          <div className="waiting-rail" role="list" aria-label="Waiting players">
            {waiting.map(({ user, hat, note }) => (
              <span className="waiting-chair" role="listitem" key={user.id}>
                <TablePortrait name={user.name} src={user.avatar} hat={hat} />
                <span className="waiting-name">{user.name}</span>
                <span className="waiting-note">{note}</span>
              </span>
            ))}
          </div>
        )}
        <div ref={arena} className={`table-arena${hand ? ' hand-active' : ''}${hand !== null && !myTurn ? ' dimmed' : ''}`}>
          <div className="table-center">
          <div className={`table-board${result ? ' result-stage' : ''}`} ref={boardRef}>
            {hand ? (
              <>
                <p className="board-street">{street} <span aria-hidden="true">·</span> Hand {hand.id}</p>
                <div className="table-pot">
                  <p className="board-pot">
                    <span>Pot</span> <strong>{format(hand.pot)}</strong>{unit && <span className="visually-hidden"> {unit}</span>}
                  </p>
                  {hand.pot > 0 && <ChipStackPile amount={hand.pot} values={values} className="table-pot-chips" maxDiscs={6} />}
                </div>
                <SidePots pots={hand.pots} format={format} />
              </>
            ) : result ? <BoardResult last={result} format={format} unit={unit} /> : <>
              <strong>{statusLabel}</strong>
              {setup}
            </>}
            {result && !snapshot.closed && game.nextHandAt === null && <span className="board-status">{statusLabel}</span>}
            {board && (hand || board.length > 0) && (
              <div className="community">
                {board.length ? (
                  <ul key={boardId} className="board community-cards" role="list" aria-label="Board">
                    {board.map((card) => <Card key={card} card={card} twoSided />)}
                  </ul>
                ) : <p className="board-pending">Flop to come</p>}
              </div>
            )}
            {result && result.shown.length > 0 && <ShowdownTray last={result} />}
            {result && game.running && !game.paused && game.nextHandAt !== null && (
              <NextHandTimer key={game.nextHandAt} deadline={game.nextHandAt} clockOffset={clockOffset} />
            )}
            {hand && (
              <div className={`hand-dock${myTurn ? ' is-your-turn' : ''}`}>
                {you.cards.length > 0 && (
                  <ul className={`board hole-cards${seats[you.seat - 1]?.hand?.folded ? ' folded' : ''}`} role="list" aria-label="Your cards">
                    {you.cards.map((card) => <Card key={card} card={card} twoSided />)}
                  </ul>
                )}
                <div className="turn-state">
                  {you.cards.length > 0 && <span className="hero-hand-label">Your hand</span>}
                  <strong role="status">{game.paused ? 'Hand paused' : myTurn ? 'Your turn' : acting ? `${acting.name} to act` : 'Waiting for the next action'}</strong>
                  {handLabel && <div className="made-hand" role="status" aria-label="Your hand">{handLabel}</div>}
                  {game.paused && <span>Waiting for the host to resume.</span>}
                </div>
                {clockInDock && clock}
              </div>
            )}
          </div>
          {reveal && <div className="reveal-overlay">{reveal}</div>}
          {!historyDrawer && bettingControls}
          </div>
          <ol className="seats" role="list" aria-label="Seats">
            {seats.map((seat, index) => {
              const number = index + 1;
              const previousUser = result?.players.find((player) => player.seat === number)?.userId;
              const samePlayer = !result || (seat !== null && seat.userId === previousUser);
              const shownHere = samePlayer && (result?.shown.some((player) => player.seat === number) ?? false);
              const resultBacks = !result || snapshot.closed || !samePlayer || shownHere ? null
                : latest?.seat === number && latest.action === 'fold' ? 'folded'
                : !result.showdown && result.pots[0]?.winners.some((winner) => winner.seat === number) ? 'down' : null;
              return (
                <Seat key={index} seat={seat} number={number} position={positions[index]} viewer={number === you.seat}
                  hostId={snapshot.hostId} dealer={hand?.dealer ?? game.dealer} hand={hand} values={values}
                  action={samePlayer ? notices.get(number) : undefined}
                  onEditStack={onEditStack} format={format} unit={unit}
                  resultBacks={resultBacks} clock={hand?.toAct === number && !clockInDock ? clock : undefined}
                  winner={resultWinners.has(number)}
                />
              );
            })}
          </ol>
          {flights.map((flight) => (
            <div className={`chip-fly${flight.sweep ? ' sweep' : ''}`} key={flight.key} aria-hidden="true"
              onAnimationEnd={(event) => {
                if (event.target === event.currentTarget) setFlights((current) => current.filter((chip) => chip.key !== flight.key));
              }}
              style={{
                ['--from-x' as string]: `${flight.fromX}px`,
                ['--from-y' as string]: `${flight.fromY}px`,
                ['--to-x' as string]: `${flight.toX}px`,
                ['--to-y' as string]: `${flight.toY}px`,
              }}>
              {flight.colors.map((color, index) => <span key={index} className={`chip-disc ${color}`} style={{ ['--index' as string]: index }} />)}
            </div>
          ))}
          {payouts.map((flight) => (
            <div className="chip-fly payout" key={flight.key} aria-hidden="true"
              onAnimationEnd={(event) => {
                if (event.target === event.currentTarget) setPayouts((current) => current.filter((chip) => chip.key !== flight.key));
              }}
              style={{
                ['--from-x' as string]: `${flight.fromX}px`,
                ['--from-y' as string]: `${flight.fromY}px`,
                ['--to-x' as string]: `${flight.toX}px`,
                ['--to-y' as string]: `${flight.toY}px`,
              }}>
              {flight.colors.map((color, index) => <span key={index} className={`chip-disc ${color}`} style={{ ['--index' as string]: index }} />)}
            </div>
          ))}
          {last && !historyDrawer && (
            <div className="hand-recap-shell" ref={recapShell}>
              <span className="hand-recap-outcome" aria-hidden="true">{mainPotSummary(last, format, unit)}</span>
              <details className="hand-recap" open={recapOpen} onToggle={(event) => setRecapOpen(event.currentTarget.open)}>
                <summary>Hand {last.id} details</summary>
                <HandResult last={last} format={format} unit={unit} />
              </details>
            </div>
          )}
          {historyDrawer}
        </div>
        <div className="table-dock">
          {historyDrawer && bettingControls}
          {children}
        </div>
      </section>
    </>
  );
}

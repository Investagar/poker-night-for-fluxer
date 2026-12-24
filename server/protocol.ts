/** Shared wire types and constants for the server and the browser build. */

export const PROTOCOL_VERSION = 10;
export const MAX_MINOR = 100_000_000_000;
export const MAX_CHIPS = 1_000_000_000;
export const MAX_CORRECTION_REASON = 120;

export const AMOUNT_DISPLAYS = ['chips', 'currency'] as const;
export type AmountDisplay = (typeof AMOUNT_DISPLAYS)[number];

export const CHIP_COLORS = ['white', 'red', 'blue', 'green', 'black'] as const;
export type ChipColor = (typeof CHIP_COLORS)[number];
export type ChipDenominations = Record<ChipColor, number>;

/**
 * Chip values follow the big blind so a stack breaks into a readable handful of colors; white stays one unit.
 * The 1 / 5 / 10 / 25 / 100 ladder is the 5/10-blind baseline. Tables never configure colors by hand.
 */
export function chipDenominations(bigBlind: number): ChipDenominations {
  const unit = Math.max(1, Math.min(Math.floor(bigBlind / 10), MAX_CHIPS / 100));
  return { white: 1, red: unit * 5, blue: unit * 10, green: unit * 25, black: unit * 100 };
}

export const AVATAR_HATS = ['none', 'duck', 'wizard', 'santa', 'cowboy'] as const;
export type AvatarHat = (typeof AVATAR_HATS)[number];

export const TABLE_ROOMS = ['after-hours', 'winter-lodge', 'moonbase'] as const;
export type TableRoom = (typeof TABLE_ROOMS)[number];

export type AppearanceCommand = { type: 'set-room'; room: TableRoom } | { type: 'set-hat'; hat: AvatarHat };

export interface User {
  id: string;
  name: string;
  avatar: string | null;
}

export interface InstanceBranding {
  name: string;
  logoUrl: string | null;
  themeColor: string | null;
}

export const DEFAULT_INSTANCE_BRANDING: InstanceBranding = { name: 'Fluxer', logoUrl: null, themeColor: null };

/** Cards on the wire are rank + suit, e.g. `As`, `Td`, `2c`. */
export type CardName = string;

export type Action = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';
export type Street = 'preflop' | 'flop' | 'turn' | 'river';

export interface Settings {
  smallBlind: number;
  bigBlind: number;
  turnSeconds: number;
  /** Default chips for the table master's issuance form. */
  startingChips: number;
  /** Default recorded buy-in for that form, in integer minor units of `currency`. */
  buyInMinor: number;
  currency: string;
  /** How the felt renders chip units: raw numbers or the table currency at one unit per chip. */
  displayUnit: AmountDisplay;
  /** Value of one chip in currency minor units; currency displays convert through it so cents work. */
  chipValueMinor: number;
}

/** A player's public part in the current hand. Hole cards are never included here. */
export interface SeatHand {
  bet: number;
  total: number;
  folded: boolean;
  allIn: boolean;
}

export interface TableAction {
  id: string;
  seat: number;
  street: Street;
  action: Action;
  /** Actual call, or the street total for a bet/raise. */
  amount: number | null;
  spent: number;
}

export interface SeatView {
  seat: number;
  userId: string;
  name: string;
  avatar: string | null;
  hat: AvatarHat;
  connected: boolean;
  stack: number;
  away: boolean;
  pendingAdjustment: number | null;
  hand: SeatHand | null;
}

export interface HandView {
  id: number;
  street: Street;
  board: CardName[];
  dealer: number;
  smallBlind: number;
  bigBlind: number;
  pot: number;
  /** Matched contributions, excluding the uncalled top wager. */
  pots: { amount: number }[];
  currentBet: number;
  toAct: number | null;
  turn: number;
  /** Server-clock epoch milliseconds; null while paused. */
  deadline: number | null;
}

export interface Options {
  fold: boolean;
  check: boolean;
  call: number;
  /** Bet (nothing bet yet this street) or raise, as a total street bet between min and max. */
  raise: { kind: 'bet' | 'raise'; min: number; max: number } | null;
}

export interface LastHand {
  id: number;
  board: CardName[];
  showdown: boolean;
  pots: { amount: number; eligible: number[]; winners: { seat: number; amount: number }[] }[];
  /** Live showdown hands and any uncontested winner who chose to show. */
  shown: { seat: number; cards: CardName[]; label: string }[];
  net: { seat: number; amount: number }[];
}

export interface EntryRequest {
  id: number;
  user: User;
}

export interface EntryStatus {
  status: 'none' | 'waiting' | 'declined' | 'seated' | 'closed';
  requestId?: number;
}

export interface Snapshot {
  v: typeof PROTOCOL_VERSION;
  type: 'snapshot';
  tableId: string;
  version: number;
  serverNow: number;
  hostId: string;
  closed: boolean;
  room: TableRoom;
  currencyLocked: boolean;
  displayConfigured: boolean;
  botPosts: boolean;
  settings: Settings;
  game: {
    running: boolean;
    paused: boolean;
    handNo: number;
    dealer: number | null;
    nextHandAt: number | null;
    revealPending: boolean;
  };
  seats: (SeatView | null)[];
  spectators: User[];
  actions: TableAction[];
  /** Only the table master gets the pending entry queue. */
  entryRequests: EntryRequest[];
  hand: HandView | null;
  /** Private to the recipient. */
  you: {
    seat: number;
    cards: CardName[];
    options: Options | null;
    boughtIn: boolean;
    spectating: boolean;
    revealUntil: number | null;
  };
  last: HandHistory | null;
}

export interface TableSummary {
  id: string;
  hostName: string;
  host: boolean;
  players: number;
}

export type LedgerKind = 'buy-in' | 'rebuy' | 'cash-out';

export interface LedgerEntry {
  id: number;
  kind: LedgerKind;
  userId: string;
  name: string;
  actorId: string;
  actorName: string;
  commandId: string;
  amountMinor: number;
  currency: string;
  chips: number;
  createdAt: number;
  /** A revision references the original entry, even after multiple corrections. */
  correction: { entryId: number; reason: string; voided: boolean } | null;
  superseded: boolean;
  chipCorrectionAvailable: boolean;
}

export interface HandHistory extends LastHand {
  endedAt: number;
  players: { seat: number; userId: string; name: string }[];
}

export interface HistoryTable {
  id: string;
  hostName: string;
  closed: boolean;
}

export interface ChipAdjustment {
  id: number;
  name: string;
  actorName: string;
  delta: number;
  reason: string;
  createdAt: number;
  appliedAt: number | null;
}

export interface LedgerView {
  tableId: string;
  host: boolean;
  hostName: string;
  closed: boolean;
  botPosts: boolean;
  settings: Settings;
  entries: LedgerEntry[];
  totals: { userId: string; name: string; currency: string; inMinor: number; outMinor: number; netMinor: number }[];
  hands: HandHistory[];
  next: number | null;
  nextHand: number | null;
  adjustments: ChipAdjustment[];
  nextAdjustment: number | null;
  outstanding: { userId: string; name: string; stack: number }[];
}

export type NotificationRequest = { id: string; type: 'invite'; token: string } | { id: string; type: 'settlement' };

export interface NotificationResult {
  status: 'pending' | 'sent' | 'unconfirmed';
  messageId: string | null;
}

export type Command =
  | { type: 'act'; handId: number; turn: number; action: Action; amount?: number }
  | { type: 'settings'; settings: Partial<Settings> }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'continue' }
  | { type: 'deal-now' }
  | { type: 'pause' }
  | { type: 'reveal'; handId: number; show: boolean }
  | { type: 'adjust-stack'; userId: string; expectedStack: number; stack: number; reason?: string }
  | { type: 'transfer-host'; userId: string }
  | AppearanceCommand
  | { type: 'resume' }
  | { type: 'buyin'; userId: string; amountMinor: number; currency: string; chips: number; requestId?: number }
  | { type: 'cashout'; userId: string; amountMinor: number; currency: string; chips: number }
  | { type: 'correct-ledger'; entryId: number; amountMinor: number; chips: number; reason: string }
  | { type: 'decline-entry'; requestId: number }
  | { type: 'back' }
  | { type: 'leave' }
  | { type: 'close' };

export interface CommandMessage {
  v: typeof PROTOCOL_VERSION;
  type: 'command';
  /** Client-chosen unique ID, 8–64 characters of `[A-Za-z0-9_-]`. Retrying with the same ID returns the first result. */
  id: string;
  command: Command;
}

export type Ack =
  | { v: typeof PROTOCOL_VERSION; type: 'ack'; id: string; ok: true; version: number }
  | { v: typeof PROTOCOL_VERSION; type: 'ack'; id: string; ok: false; code: string; error: string };

export type ServerMessage =
  | Snapshot
  | Ack
  | { v: typeof PROTOCOL_VERSION; type: 'tick'; serverNow: number }
  | { v: typeof PROTOCOL_VERSION; type: 'error'; code: string; error: string };

import { createHash, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.ts';
import { type Card, cardName } from './game/cards.ts';
import {
  act,
  buyIn,
  changeSettings,
  comeBack,
  type Context,
  dealHand,
  dealNow,
  DEFAULT_SETTINGS,
  type Game,
  layerPots,
  leave,
  maybeSchedule,
  NEW_GAME,
  options,
  pause,
  resume,
  RuleError,
  SHOWN_HOLD_MS,
  startGame,
  stopGame,
  type TableState,
  timeout,
} from './game/engine.ts';
import { describe, evaluate } from './game/evaluate.ts';
import { shuffledDeck } from './game/shuffle.ts';
import { isRecord } from './guards.ts';
import type { Ledger } from './ledger.ts';
import {
  type Ack,
  type Action,
  AVATAR_HATS,
  type AvatarHat,
  type Command,
  MAX_CHIPS,
  MAX_CORRECTION_REASON,
  MAX_MINOR,
  PROTOCOL_VERSION,
  type SeatView,
  type Settings,
  type Snapshot,
  TABLE_ROOMS,
  type TableRoom,
} from './protocol.ts';
import { SEATS, Tables } from './tables.ts';

export const COMMAND_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ACTIONS = new Set<string>(['fold', 'check', 'call', 'bet', 'raise', 'allin']);
const HOST_COMMANDS: Partial<Record<Command['type'], true>> = {
  settings: true,
  start: true,
  stop: true,
  continue: true,
  pause: true,
  resume: true,
  'deal-now': true,
  close: true,
  cashout: true,
  buyin: true,
  'correct-ledger': true,
  'decline-entry': true,
  'adjust-stack': true,
  'transfer-host': true,
};

function isAvatarHat(value: unknown): value is AvatarHat {
  return AVATAR_HATS.some((hat) => hat === value);
}

interface TableRow {
  host_id: string;
  closed_at: number | null;
  version: number;
  settings: string | null;
  display_configured: number;
  game: string | null;
  room: TableRoom;
}

interface SeatRow {
  seat: number;
  user_id: string;
  stack: number;
  away: number;
  missed: number;
}

function isAction(value: string): value is Action {
  return ACTIONS.has(value);
}

/** Production's first-button draw: a uniform random eligible seat. */
function drawDealer(seats: number[]): number {
  return seats[randomInt(seats.length)];
}

function isCount(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

/** Validates a command's shape at the socket boundary. Rule legality is the engine's job. */
export function parseCommand(value: unknown): Command {
  const bad = new RuleError('bad-command', 'That command is not valid.');
  if (!isRecord(value)) throw bad;
  const type = value.type;
  switch (type) {
    case 'act': {
      const { handId, turn, action, amount } = value;
      if (!isCount(handId, 1) || !isCount(turn, 0) || typeof action !== 'string' || !isAction(action)) throw bad;
      if (amount === undefined) return { type, handId, turn, action };
      if (!isCount(amount, 0)) throw bad;
      return { type, handId, turn, action, amount };
    }
    case 'settings': {
      const settings = value.settings;
      if (
        !isRecord(settings) ||
        !Object.keys(settings).length ||
        Object.entries(settings).some(
          ([key, item]) =>
            !Object.hasOwn(DEFAULT_SETTINGS, key) || typeof item !== typeof DEFAULT_SETTINGS[key as keyof Settings],
        )
      ) {
        throw new RuleError('bad-settings', 'Supply at least one valid table setting.');
      }
      return { type, settings: settings as Partial<Settings> };
    }
    case 'start':
      if (Object.keys(value).length !== 1) throw bad;
      return { type };
    case 'buyin':
    case 'cashout': {
      const { amountMinor, chips, currency, userId } = value;
      if (
        !isCount(amountMinor, 0) ||
        amountMinor > MAX_MINOR ||
        !isCount(chips, 0) ||
        typeof currency !== 'string' ||
        !/^[A-Z]{3}$/.test(currency)
      )
        throw bad;
      if (type === 'buyin') {
        if (typeof userId !== 'string' || !/^\d{1,20}$/.test(userId) || chips === 0) throw bad;
        const { requestId } = value;
        if (requestId !== undefined && !isCount(requestId, 1)) throw bad;
        return { type, userId, amountMinor, currency, chips, ...(requestId === undefined ? {} : { requestId }) };
      }
      if (typeof userId !== 'string' || !/^\d{1,20}$/.test(userId)) throw bad;
      return { type, userId, amountMinor, currency, chips };
    }
    case 'correct-ledger': {
      const { entryId, amountMinor, chips, reason } = value;
      if (!isCount(entryId, 1) || !isCount(amountMinor, 0) || amountMinor > MAX_MINOR || !isCount(chips, 0)) throw bad;
      if (typeof reason !== 'string') throw bad;
      const trimmed = reason.trim();
      if (!trimmed || trimmed.length > MAX_CORRECTION_REASON) throw bad;
      return { type, entryId, amountMinor, chips, reason: trimmed };
    }
    case 'decline-entry': {
      if (!isCount(value.requestId, 1)) throw bad;
      return { type, requestId: value.requestId };
    }
    case 'adjust-stack': {
      const { userId, expectedStack, stack, reason } = value;
      if (
        typeof userId !== 'string' ||
        !/^\d{1,20}$/.test(userId) ||
        !isCount(expectedStack, 0) ||
        !isCount(stack, 0) ||
        stack > SEATS * MAX_CHIPS ||
        (reason !== undefined && typeof reason !== 'string')
      )
        throw bad;
      const trimmed = reason?.trim() ?? '';
      if (trimmed.length > MAX_CORRECTION_REASON) throw bad;
      return { type, userId, expectedStack, stack, reason: trimmed };
    }
    case 'reveal':
      if (!isCount(value.handId, 1) || typeof value.show !== 'boolean') throw bad;
      return { type, handId: value.handId, show: value.show };
    case 'transfer-host':
      if (typeof value.userId !== 'string' || !/^\d{1,20}$/.test(value.userId)) throw bad;
      return { type, userId: value.userId };
    case 'set-hat':
      if (!isAvatarHat(value.hat) || Object.keys(value).length !== 2) throw bad;
      return { type, hat: value.hat };
    case 'set-room': {
      const room = TABLE_ROOMS.find((room) => room === value.room);
      if (room === undefined || Object.keys(value).length !== 2) throw bad;
      return { type, room };
    }
    case 'continue':
    case 'deal-now':
    case 'pause':
    case 'stop':
    case 'resume':
    case 'back':
    case 'leave':
    case 'close':
      return { type };
    default:
      throw new RuleError('unknown-command', 'Unknown command.');
  }
}

function failure(id: string, error: RuleError): Ack {
  return { v: PROTOCOL_VERSION, type: 'ack', id, ok: false, code: error.code, error: error.message };
}

/**
 * The single authority for table state. Every change runs in one SQLite transaction that also records the command
 * for deduplication; listeners hear about it only after commit.
 */
export class Play {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly deck: () => Card[];
  /** Draws the table's first button from the funded seats; production uses node:crypto, tests may fix it. */
  private readonly dealer: (seats: number[]) => number;
  private readonly ledger: Ledger;
  private readonly botPosts: boolean;
  private readonly tables: Tables;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  onChange: (tableId: string) => void = () => {};
  onError: (error: unknown) => void = () => {};
  isConnected: (tableId: string, userId: string) => boolean = () => false;

  constructor(
    db: DatabaseSync,
    now: () => number,
    ledger: Ledger,
    botPosts: boolean,
    tables: Tables,
    deck: () => Card[] = shuffledDeck,
    dealer: (seats: number[]) => number = drawDealer,
  ) {
    this.db = db;
    this.now = now;
    this.deck = deck;
    this.dealer = dealer;
    this.ledger = ledger;
    this.botPosts = botPosts;
    this.tables = tables;
  }

  private context(): Context {
    return { now: this.now(), deck: this.deck, dealer: this.dealer };
  }

  canContinue(tableId: string, userId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT tables.game FROM tables JOIN seats ON seats.table_id = tables.id
      WHERE tables.id = ? AND tables.closed_at IS NULL AND seats.user_id = ?`,
      )
      .get(tableId, userId);
    if (typeof row?.game !== 'string') return false;
    const game: Game = JSON.parse(row.game);
    return !game.paused && (game.hand !== null || game.nextHandAt !== null);
  }

  private load(tableId: string): { row: TableRow; state: TableState } {
    // Row shapes mirror the STRICT schema in db.ts.
    const row = this.db
      .prepare('SELECT host_id, closed_at, version, settings, display_configured, game, room FROM tables WHERE id = ?')
      .get(tableId) as TableRow | undefined;
    if (!row) throw new RuleError('not-found', 'Table not found.');
    const seats = this.db
      .prepare('SELECT seat, user_id, stack, away, missed FROM seats WHERE table_id = ? ORDER BY seat')
      .all(tableId) as unknown as SeatRow[];
    const game: Game = row.game ? JSON.parse(row.game) : structuredClone(NEW_GAME);
    return {
      row,
      state: {
        settings: row.settings ? JSON.parse(row.settings) : { ...DEFAULT_SETTINGS },
        seats: seats.map((s) => ({
          seat: s.seat,
          userId: s.user_id,
          stack: s.stack,
          away: s.away === 1,
          missed: s.missed,
        })),
        game,
      },
    };
  }

  private save(tableId: string, state: TableState): number {
    const update = this.db.prepare('UPDATE seats SET stack = ?, away = ?, missed = ? WHERE table_id = ? AND seat = ?');
    for (const s of state.seats) update.run(s.stack, s.away ? 1 : 0, s.missed, tableId, s.seat);
    const kept = state.seats.map((s) => s.seat);
    this.db
      .prepare(`DELETE FROM seats WHERE table_id = ? AND seat NOT IN (${kept.map(() => '?').join(',')})`)
      .run(tableId, ...kept);
    const row = this.db
      .prepare('UPDATE tables SET settings = ?, game = ?, version = version + 1 WHERE id = ? RETURNING version')
      .get(JSON.stringify(state.settings), JSON.stringify(state.game), tableId);
    if (typeof row?.version !== 'number') throw new Error('table vanished during save');
    return row.version;
  }

  private checkChipSupply(tableId: string, state: TableState, delta: number): void {
    const stacks = state.seats.reduce((sum, s) => sum + s.stack, 0);
    const pot = state.game.hand?.players.reduce((sum, p) => sum + p.total, 0) ?? 0;
    const reserved = this.ledger.pendingAdjustments(tableId).reduce((sum, p) => sum + p.delta, 0);
    if (stacks + pot + reserved + delta > SEATS * MAX_CHIPS) {
      throw new RuleError('chips-in-play', 'The table chip supply is exhausted.');
    }
  }

  private recordFinishedHand(tableId: string, state: TableState, previousId: number | undefined, now: number): void {
    const { last } = state.game;
    if (!last || last.id === previousId) return;
    this.ledger.recordHand(tableId, last);
    const queued = this.ledger.pendingAdjustments(tableId);
    if (queued.length === 0) return;
    for (const adjustment of queued) {
      // An all-in player cannot leave or be cashed out before the hand ends.
      const player = state.seats.find((s) => s.userId === adjustment.userId)!;
      player.stack += adjustment.delta;
    }
    this.ledger.markAdjustmentsApplied(tableId, now);
    maybeSchedule(state, now);
  }

  private apply(userId: string, tableId: string, id: string, command: Command): number {
    const { row, state } = this.load(tableId);
    if (row.closed_at !== null && command.type !== 'reveal')
      throw new RuleError('table-closed', 'This table has closed.');
    const seat = state.seats.find((s) => s.userId === userId)?.seat;
    if (seat === undefined) throw new RuleError('not-seated', 'You no longer have a seat at this table.');
    const host = row.host_id === userId;
    const ctx = this.context();
    if (!host && HOST_COMMANDS[command.type]) {
      throw new RuleError('host-only', 'Only the host can do that.');
    }
    if (
      !row.display_configured &&
      (command.type === 'buyin' || command.type === 'adjust-stack' || command.type === 'start')
    ) {
      throw new RuleError(
        'setup-required',
        'Choose table units and set both blinds before funding seats or starting play.',
      );
    }
    const { game } = state;
    const previousId = game.last?.id;
    switch (command.type) {
      case 'act':
        act(state, seat, command.handId, command.turn, command.action, command.amount, ctx);
        break;
      case 'settings': {
        const currency = state.settings.currency;
        changeSettings(state, command.settings);
        if (state.settings.currency !== currency && this.ledger.currency(tableId) !== null) {
          throw new RuleError('currency-locked', 'Currency cannot change after the first ledger entry.');
        }
        if (!row.display_configured) {
          const { displayUnit, smallBlind, bigBlind } = command.settings;
          if (displayUnit === undefined || smallBlind === undefined || bigBlind === undefined) {
            throw new RuleError('setup-required', 'Choose table units and set both blinds together.');
          }
          this.db.prepare('UPDATE tables SET display_configured = 1 WHERE id = ?').run(tableId);
        }
        break;
      }
      case 'start':
        startGame(state, ctx);
        break;
      case 'stop':
        stopGame(state);
        break;
      case 'continue':
        if (!game.handNo) throw new RuleError('not-started', 'Start the game before enabling automatic dealing.');
        game.running = true;
        maybeSchedule(state, ctx.now);
        break;
      case 'deal-now':
        dealNow(state, ctx);
        break;
      case 'pause':
        if (!pause(state, ctx.now)) throw new RuleError('cannot-pause', 'There is no running hand or deal to pause.');
        break;
      case 'resume':
        resume(state, ctx);
        break;
      case 'transfer-host':
        if (
          command.userId === userId ||
          !state.seats.some((s) => s.userId === command.userId) ||
          !this.isConnected(tableId, command.userId)
        ) {
          throw new RuleError('host-target', 'Choose another seated player who is connected.');
        }
        return this.tables.transferHost(tableId, command.userId);
      case 'set-hat':
        this.db
          .prepare('UPDATE seats SET hat = ? WHERE table_id = ? AND user_id = ?')
          .run(command.hat, tableId, userId);
        this.db.prepare('UPDATE tables SET version = version + 1 WHERE id = ?').run(tableId);
        return row.version + 1;
      case 'set-room':
        this.db.prepare('UPDATE tables SET room = ?, version = version + 1 WHERE id = ?').run(command.room, tableId);
        return row.version + 1;
      case 'reveal': {
        const winner = game.privateWinner;
        const last = game.last;
        if (!winner || winner.userId !== userId || last?.id !== command.handId || ctx.now >= winner.until) {
          throw new RuleError('reveal-unavailable', 'The option to show these cards is no longer available.');
        }
        if (command.show) {
          last.shown.push({
            seat: winner.seat,
            userId,
            cards: winner.cards,
            label: describe(evaluate([...winner.cards, ...last.board])),
          });
          this.ledger.recordReveal(tableId, last);
        }
        delete game.privateWinner;
        if (command.show) {
          if (game.nextHandAt !== null) game.nextHandAt = ctx.now + SHOWN_HOLD_MS;
          else if (game.paused) game.pausedMs = SHOWN_HOLD_MS;
        }
        break;
      }
      case 'adjust-stack': {
        const target = state.seats.find((s) => s.userId === command.userId);
        if (!target || target.stack !== command.expectedStack) {
          throw new RuleError('stale-stack', 'The player or their stack changed. Review it before saving.');
        }
        if (game.hand && !game.paused) throw new RuleError('hand-in-progress', 'Pause the hand before editing chips.');
        const player = game.hand?.players.find((p) => p.seat === target.seat);
        const queued = player?.allIn === true;
        const delta = command.stack - target.stack;
        if (delta === 0) throw new RuleError('unchanged-stack', 'Enter a different chip balance.');
        if (this.ledger.pendingAdjustments(tableId).some((edit) => edit.userId === target.userId)) {
          throw new RuleError(
            'adjustment-pending',
            'This player already has a correction waiting for the hand to finish.',
          );
        }
        if (player && !player.folded && !queued && command.stack === 0) {
          throw new RuleError(
            'active-stack',
            'Keep at least one available chip for a player still betting, or edit the stack after the hand.',
          );
        }
        this.checkChipSupply(tableId, state, delta);
        this.ledger.recordAdjustment(tableId, target.userId, userId, id, delta, command.reason ?? '', ctx.now, queued);
        if (!queued) {
          target.stack = command.stack;
          maybeSchedule(state, ctx.now);
        }
        break;
      }
      case 'buyin': {
        let target = state.seats.find((s) => s.userId === command.userId);
        if (command.requestId !== undefined) {
          if (target) throw new RuleError('stale-buyin', 'That entry request has already been used.');
          const taken = state.seats.map((s) => s.seat);
          const free = this.tables.approveEntry(tableId, command.userId, command.requestId, taken);
          target = { seat: free, userId: command.userId, stack: 0, away: false, missed: 0 };
          state.seats.push(target);
        }
        if (target?.stack) throw new RuleError('has-chips', 'Rebuys require an empty stack.');
        if (!target) throw new RuleError('stale-buyin', 'That player no longer has a seat at this table.');
        if (command.currency !== state.settings.currency) {
          throw new RuleError('stale-buyin', 'The table currency changed. Review the issuance before confirming.');
        }
        if (
          !Number.isSafeInteger(command.chips) ||
          command.chips < 1 ||
          command.chips > MAX_CHIPS ||
          !Number.isSafeInteger(command.amountMinor) ||
          command.amountMinor > MAX_MINOR
        ) {
          throw new RuleError('bad-chips', 'The issuance must be a whole number of chip units within the table limit.');
        }
        this.checkChipSupply(tableId, state, command.chips);
        buyIn(state, target.seat, ctx, command.chips);
        this.ledger.record(tableId, {
          userId: target.userId,
          actorId: userId,
          commandId: id,
          kind: this.ledger.hasBuyIn(tableId, target.userId) ? 'rebuy' : 'buy-in',
          amountMinor: command.amountMinor,
          currency: command.currency,
          chips: command.chips,
          createdAt: ctx.now,
          handNo: state.game.handNo,
        });
        break;
      }
      case 'correct-ledger': {
        if (state.game.hand) throw new RuleError('hand-in-progress', 'Corrections apply between hands.');
        const { entryId, amountMinor, chips, reason } = command;
        const receipt = this.ledger.receipt(tableId, entryId);
        if (!receipt || receipt.superseded || receipt.voided) {
          throw new RuleError(
            'stale-correction',
            'That receipt no longer exists, was voided, or was already superseded.',
          );
        }
        const issuing = receipt.kind !== 'cash-out';
        const voided = issuing && chips === 0 && amountMinor === 0;
        if (!issuing && chips !== 0) throw new RuleError('bad-chips', 'Cash-out corrections change money only.');
        if (issuing && (chips > MAX_CHIPS || (chips === 0 && !voided))) {
          throw new RuleError('bad-chips', 'Enter a positive chip count or void the whole issuance.');
        }
        const chipFix = issuing && chips !== receipt.chips;
        if (chipFix && !receipt.chipAvailable) {
          throw new RuleError('stale-correction', 'Only the latest unplayed issuance can change the chip stack.');
        }
        if (!chipFix && amountMinor === receipt.amountMinor) {
          throw new RuleError('stale-correction', 'Nothing changes; the receipt already records those terms.');
        }
        if (chipFix) {
          this.checkChipSupply(tableId, state, chips - receipt.chips);
          state.seats.find((s) => s.userId === receipt.userId)!.stack = chips;
          maybeSchedule(state, ctx.now);
        }
        this.ledger.record(tableId, {
          userId: receipt.userId,
          actorId: userId,
          commandId: id,
          amountMinor,
          currency: receipt.currency,
          kind: receipt.kind,
          chips: issuing && !voided ? chips : receipt.chips,
          createdAt: ctx.now,
          handNo: receipt.handNo,
          correction: { entryId: receipt.rootId, reason, voided },
        });
        break;
      }
      case 'cashout': {
        if (state.game.hand) throw new RuleError('hand-in-progress', 'Cash out between hands.');
        const target = state.seats.find((s) => s.userId === command.userId);
        if (!target || target.stack !== command.chips || command.currency !== state.settings.currency) {
          throw new RuleError(
            'stale-cashout',
            'The player, stack, or currency changed. Review the cash-out before confirming.',
          );
        }
        if (target.stack < 1) throw new RuleError('stale-cashout', 'That player has no chips to cash out.');
        this.ledger.record(tableId, {
          userId: target.userId,
          actorId: userId,
          commandId: id,
          kind: 'cash-out',
          amountMinor: command.amountMinor,
          currency: command.currency,
          chips: target.stack,
          createdAt: ctx.now,
          handNo: null,
        });
        target.stack = 0;
        maybeSchedule(state, ctx.now);
        break;
      }
      case 'decline-entry': {
        this.tables.declineEntry(tableId, command.requestId);
        break;
      }
      case 'back':
        comeBack(state, seat, ctx);
        break;
      case 'leave':
        if (host) throw new RuleError('host-stays', 'The host keeps their seat; close the table instead.');
        leave(state, seat);
        break;
      case 'close':
        if (state.game.hand) throw new RuleError('hand-in-progress', 'Close the table between hands.');
        stopGame(state);
        game.paused = false;
        delete game.pausedMs;
        this.db.prepare('UPDATE tables SET closed_at = ? WHERE id = ?').run(ctx.now, tableId);
        this.db
          .prepare('UPDATE invites SET revoked_at = ? WHERE table_id = ? AND revoked_at IS NULL')
          .run(ctx.now, tableId);
        break;
      default: {
        const never: never = command;
        throw new RuleError('unknown-command', `Unknown command ${String(never)}.`);
      }
    }
    this.recordFinishedHand(tableId, state, previousId, ctx.now);
    return this.save(tableId, state);
  }

  /**
   * Applies a player's command once. A retry with the same ID and payload returns the first result, even after a
   * restart; reusing an ID for a different payload is refused. Rule failures are recorded too, so a retry can never
   * succeed later against a different turn.
   */
  command(userId: string, tableId: string, id: string, payload: unknown): Ack {
    let command: Command;
    try {
      command = parseCommand(payload);
    } catch (error) {
      if (error instanceof RuleError) return failure(id, error);
      throw error;
    }
    const hash = createHash('sha256').update(JSON.stringify(command)).digest('base64url');
    const { ack, changed } = transaction(this.db, () => {
      const prior = this.db
        .prepare(
          'SELECT payload_hash, result, command_type FROM commands WHERE table_id = ? AND user_id = ? AND command_id = ?',
        )
        .get(tableId, userId, id);
      if (prior) {
        const reused = prior.payload_hash !== hash;
        const audited =
          ['buyin', 'cashout', 'correct-ledger', 'adjust-stack'].includes(command.type) ||
          ['buyin', 'cashout', 'correct-ledger', 'adjust-stack'].includes(String(prior.command_type));
        if (audited) {
          this.db
            .prepare(
              'INSERT INTO command_retries (table_id, user_id, command_id, received_hash, reused, attempted_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run(tableId, userId, id, hash, reused ? 1 : 0, this.now());
        }
        if (reused)
          return {
            ack: failure(id, new RuleError('command-id-reused', 'That command ID was already used.')),
            changed: false,
          };
        const stored: Ack = JSON.parse(String(prior.result));
        const ack: Ack = { ...stored, v: PROTOCOL_VERSION };
        return { ack, changed: false };
      }
      let result: Ack;
      this.db.exec('SAVEPOINT command');
      try {
        result = { v: PROTOCOL_VERSION, type: 'ack', id, ok: true, version: this.apply(userId, tableId, id, command) };
        this.db.exec('RELEASE command');
      } catch (error) {
        this.db.exec('ROLLBACK TO command');
        this.db.exec('RELEASE command');
        if (!(error instanceof RuleError)) throw error;
        result = failure(id, error);
      }
      this.db
        .prepare(
          'INSERT INTO commands (table_id, user_id, command_id, payload_hash, result, created_at, command_type) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(tableId, userId, id, hash, JSON.stringify(result), this.now(), command.type);
      return { ack: result, changed: result.ok };
    });
    if (changed) this.committed(tableId);
    return ack;
  }

  private committed(tableId: string): void {
    this.schedule(tableId);
    this.onChange(tableId);
  }

  /** Fires when a turn deadline or the next deal is due, on the server clock. */
  wake(tableId: string): void {
    clearTimeout(this.timers.get(tableId));
    this.timers.delete(tableId);
    try {
      const changed = transaction(this.db, () => {
        const { state } = this.load(tableId);
        const ctx = this.context();
        const { game } = state;
        const previousId = game.last?.id;
        let due = false;
        if (game.privateWinner && game.privateWinner.until <= ctx.now) {
          delete game.privateWinner;
          due = true;
        }
        const hand = game.hand;
        if (hand) due = timeout(state, hand.id, hand.turn, ctx) || due;
        else if (game.nextHandAt !== null && game.nextHandAt <= ctx.now) {
          dealHand(state, ctx);
          due = true;
        }
        if (due) {
          this.recordFinishedHand(tableId, state, previousId, ctx.now);
          this.save(tableId, state);
        }
        return due;
      });
      if (changed) this.onChange(tableId);
    } catch (error) {
      this.onError(error);
    }
    this.schedule(tableId);
  }

  private schedule(tableId: string): void {
    clearTimeout(this.timers.get(tableId));
    this.timers.delete(tableId);
    const row = this.db.prepare('SELECT game FROM tables WHERE id = ?').get(tableId);
    if (typeof row?.game !== 'string') return;
    const game: Game = JSON.parse(row.game);
    const at = Math.min(
      (game.hand ? game.hand.deadline : game.nextHandAt) ?? Infinity,
      game.privateWinner?.until ?? Infinity,
    );
    if (at === Infinity) return;
    const timer = setTimeout(() => this.wake(tableId), Math.max(0, at - this.now()));
    timer.unref();
    this.timers.set(tableId, timer);
  }

  /** On startup: freeze interrupted hands for the host to resume, so downtime never times anyone out. */
  recover(): void {
    const ids = this.db
      .prepare(
        `SELECT id FROM tables WHERE game IS NOT NULL
      AND (closed_at IS NULL OR json_type(game, '$.privateWinner') = 'object')`,
      )
      .all()
      .map((row) => String(row.id));
    for (const id of ids) {
      transaction(this.db, () => {
        const { state } = this.load(id);
        if (state.game.hand && pause(state, this.now())) {
          // The interrupted action gets a full clock; a host-paused action keeps its saved time.
          delete state.game.pausedMs;
          this.save(id, state);
        }
      });
      this.schedule(id);
    }
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** The table as one player may see it: their own hole cards only, never the deck or anyone else's cards. */
  view(tableId: string, userId: string, connected: Set<string>): Snapshot {
    const { row, state } = this.load(tableId);
    const profiles = new Map(
      this.db
        .prepare(
          `SELECT seats.seat, seats.hat, users.name, users.avatar
      FROM seats JOIN users ON users.id = seats.user_id WHERE seats.table_id = ?`,
        )
        .all(tableId)
        .map((p) => [
          p.seat,
          {
            name: String(p.name),
            avatar: typeof p.avatar === 'string' ? p.avatar : null,
            hat: isAvatarHat(p.hat) ? p.hat : ('none' as const),
          },
        ]),
    );
    const { game } = state;
    const hand = game.hand;
    const players = new Map(hand?.players.map((p) => [p.seat, p]));
    const pending = hand ? this.ledger.pendingAdjustments(tableId) : [];
    const requests = this.tables.entryRequests(tableId);
    const now = this.now();
    const seats: (SeatView | null)[] = Array(SEATS).fill(null);
    for (const s of state.seats) {
      const p = players.get(s.seat);
      const profile = profiles.get(s.seat);
      seats[s.seat - 1] = {
        seat: s.seat,
        userId: s.userId,
        name: profile?.name ?? 'Player',
        avatar: profile?.avatar ?? null,
        hat: profile?.hat ?? 'none',
        connected: connected.has(s.userId),
        stack: s.stack,
        away: s.away,
        pendingAdjustment: pending.find((edit) => edit.userId === s.userId)?.delta ?? null,
        hand: p ? { bet: p.bet, total: p.total, folded: p.folded, allIn: p.allIn } : null,
      };
    }
    const mine = state.seats.find((s) => s.userId === userId)?.seat ?? 0;
    const last = game.last;
    const winner = game.privateWinner;
    const revealUntil = winner?.userId === userId && winner.until > now ? winner.until : null;
    const pot = hand?.players.reduce((sum, p) => sum + p.total, 0) ?? 0;
    let pots: { amount: number }[] = [];
    if (hand && pot > 0) {
      let largest = 0;
      let matched = 0;
      for (const player of hand.players) {
        if (player.total > largest) [largest, matched] = [player.total, largest];
        else matched = Math.max(matched, player.total);
      }
      const layers = hand.players.some((p) => p.allIn)
        ? layerPots(hand.players.map((p) => ({ seat: p.seat, folded: p.folded, total: Math.min(p.total, matched) })))
        : [];
      pots = layers.length > 1 ? layers.map(({ amount }) => ({ amount })) : [{ amount: pot - largest + matched }];
    }
    return {
      v: PROTOCOL_VERSION,
      type: 'snapshot',
      tableId,
      version: row.version,
      serverNow: now,
      hostId: row.host_id,
      closed: row.closed_at !== null,
      room: row.room,
      currencyLocked: this.ledger.currency(tableId) !== null,
      displayConfigured: row.display_configured === 1,
      botPosts: this.botPosts && userId === row.host_id,
      entryRequests: userId === row.host_id ? requests : [],
      settings: state.settings,
      game: {
        running: game.running,
        paused: game.paused,
        handNo: game.handNo,
        dealer: game.dealer,
        nextHandAt: game.nextHandAt,
        revealPending: winner !== undefined && winner.until > now,
      },
      seats,
      spectators: requests.map((entry) => entry.user),
      actions: hand ? (hand.actions ?? []) : (game.actions ?? []),
      hand: hand && {
        id: hand.id,
        street: hand.street,
        board: hand.board.map(cardName),
        dealer: hand.dealer,
        smallBlind: hand.smallBlind,
        bigBlind: hand.bigBlind,
        pot,
        pots,
        currentBet: hand.currentBet,
        toAct: hand.toAct,
        turn: hand.turn,
        deadline: hand.deadline,
      },
      you: {
        seat: mine,
        cards: players.get(mine)?.hole.map(cardName) ?? [],
        options: mine ? options(state, mine) : null,
        boughtIn: mine > 0 && this.ledger.hasBuyIn(tableId, userId),
        spectating: mine === 0 && requests.some((entry) => entry.user.id === userId),
        revealUntil,
      },
      last: last && this.ledger.lastHand(tableId, last),
    };
  }
}

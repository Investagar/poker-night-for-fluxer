import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { effectiveReceipt } from './ledger.ts';

const TARGET = 1900; // Headroom below Fluxer's 2,000-character message limit.
const EMPTY =
  'Nobody is sharing recorded settlements yet. Use `!pokerleaderboard opt-in` to share yours in this channel.';
const FOOTER = '\nCash flow, not winnings. Amounts are in minor units; chips are not cash.';

interface CurrencyTotals {
  userId: string;
  name: string;
  currency: string;
  inMinor: bigint;
  outMinor: bigint;
}

interface ReplyProgress {
  response_hash: string | null;
  next_chunk: number;
}

export class PokerLeaderboard {
  private readonly db: DatabaseSync;
  private readonly scope: string;
  private readonly sending = new Map<string, Promise<void>>();
  private withdrawals = 0;

  constructor(db: DatabaseSync, scope = '') {
    this.db = db;
    this.scope = scope;
  }

  setOptIn(userId: string, enabled: boolean, messageId: string): boolean {
    // Snowflakes can exceed signed SQLite integers and JS safe numbers. Keep the opt-out
    // tombstone so an earlier Gateway event cannot opt someone back in after a reconnect.
    const changed =
      this.db
        .prepare(
          `INSERT INTO poker_leaderboard_opt_in (user_id, enabled, message_id, scope) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET
        enabled = excluded.enabled, message_id = excluded.message_id, scope = excluded.scope
      WHERE length(excluded.message_id) > length(message_id)
         OR (length(excluded.message_id) = length(message_id) AND excluded.message_id > message_id)`,
        )
        .run(userId, enabled ? 1 : 0, messageId, this.scope).changes !== 0;
    if (changed && !enabled) this.withdrawals += 1;
    return changed;
  }

  isCurrent(userId: string, messageId: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM poker_leaderboard_opt_in WHERE user_id = ? AND scope = ? AND message_id = ?')
        .get(userId, this.scope, messageId),
    );
  }

  /** Resume only an unchanged reply. Never store names or cash totals in the replay log. */
  async reply(messageId: string, post: (content: string, nonce: string) => Promise<boolean>): Promise<void> {
    for (;;) {
      const active = this.sending.get(messageId);
      if (active) {
        try {
          await active;
          return;
        } catch {
          // The in-flight attempt failed after the checkpoint; retry from the last confirmed chunk.
          continue;
        }
      }
      const previous = this.db
        .prepare('SELECT response_hash, next_chunk FROM bot_leaderboard_commands WHERE message_id = ?')
        .get(messageId) as ReplyProgress | undefined;
      if (previous?.response_hash === null) return; // Already delivered.

      const messages = this.messages();
      const empty = messages.length === 0;
      if (empty) messages.push(EMPTY);
      const hash = createHash('sha256').update(JSON.stringify(messages)).digest('base64url');
      if (previous) {
        if (previous.response_hash !== hash) return;
      } else {
        this.db
          .prepare('INSERT INTO bot_leaderboard_commands (message_id, response_hash) VALUES (?, ?)')
          .run(messageId, hash);
      }

      const withdrawals = this.withdrawals;
      const attempt = this.deliver(messageId, messages, empty, hash, previous, withdrawals, post);
      this.sending.set(messageId, attempt);
      try {
        await attempt;
      } finally {
        if (this.sending.get(messageId) === attempt) this.sending.delete(messageId);
      }
      return;
    }
  }

  private async deliver(
    messageId: string,
    messages: string[],
    empty: boolean,
    hash: string,
    previous: ReplyProgress | undefined,
    withdrawals: number,
    post: (content: string, nonce: string) => Promise<boolean>,
  ): Promise<void> {
    const confirm = this.db.prepare(
      'UPDATE bot_leaderboard_commands SET next_chunk = ?, response_hash = ? WHERE message_id = ?',
    );
    for (let i = Number(previous?.next_chunk ?? 0); i < messages.length; i++) {
      if (!(await post(messages[i], empty ? messageId : `${messageId}-${i}`))) return;
      confirm.run(i + 1, i + 1 === messages.length ? null : hash, messageId);
      // A withdrawal while the request was in flight invalidates the remaining chunks.
      if (withdrawals !== this.withdrawals) return;
    }
  }

  /** Aggregate effective journal rows across tables, never across currencies. */
  messages(): string[] {
    const statement = this.db.prepare(`SELECT e.user_id AS userId, u.name, e.currency,
        sum(CASE WHEN e.kind != 'cash-out' THEN e.amount_minor ELSE 0 END) AS inMinor,
        sum(CASE WHEN e.kind = 'cash-out' THEN e.amount_minor ELSE 0 END) AS outMinor
      FROM poker_leaderboard_opt_in o
      JOIN ledger_entries e ON e.user_id = o.user_id
      JOIN users u ON u.id = e.user_id
      WHERE o.enabled = 1 AND o.scope = ? AND ${effectiveReceipt('e')}
      GROUP BY e.table_id, e.user_id, e.currency`);
    // SQLite sums per table; accumulate across tables with exact integers.
    statement.setReadBigInts(true);
    const currencies = new Map<string, Map<string, CurrencyTotals>>();
    for (const row of statement.iterate(this.scope) as unknown as Iterable<CurrencyTotals>) {
      let players = currencies.get(row.currency);
      if (!players) {
        players = new Map();
        currencies.set(row.currency, players);
      }
      const current = players.get(row.userId);
      if (current) {
        current.inMinor += row.inMinor;
        current.outMinor += row.outMinor;
      } else {
        players.set(row.userId, row);
      }
    }

    const messages: string[] = [];
    const append = (section: string) => {
      const last = messages.at(-1);
      if (last && last.length + 2 + section.length + FOOTER.length <= TARGET) {
        messages[messages.length - 1] = `${last}\n\n${section}`;
      } else {
        messages.push(section);
      }
    };
    for (const currency of [...currencies.keys()].sort()) {
      const players = [...currencies.get(currency)!.values()].sort((a, b) => {
        const diff = b.outMinor - b.inMinor - (a.outMinor - a.inMinor);
        return diff === 0n ? (a.userId < b.userId ? -1 : 1) : diff < 0n ? -1 : 1;
      });
      const heading = `${currency} running settlements`;
      let section = heading;
      for (const player of players) {
        const name =
          player.name
            .replace(/[^\p{L}\p{N} -]+/gu, '')
            .trim()
            .slice(0, 40) || 'player';
        const row = `\n${name} — In ${player.inMinor}, Out ${player.outMinor}, Net ${player.outMinor - player.inMinor}`;
        if (section.length + row.length + FOOTER.length > TARGET) {
          append(section);
          section = heading;
        }
        section += row;
      }
      append(section);
    }
    return messages.map((message) => message + FOOTER);
  }
}

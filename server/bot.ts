import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { Problem } from './errors.ts';
import type { Fluxer, Member } from './fluxer.ts';
import { FluxerGateway } from './gateway.ts';
import { isRecord } from './guards.ts';
import { PokerLeaderboard } from './leaderboard.ts';
import { RateLimiter } from './limits.ts';
import type { Tables } from './tables.ts';

const SNOWFLAKE = /^[1-9]\d{0,19}$/;
const ROOM = '!pokernight';
const RANKING = '!pokerleaderboard';
const OPT_IN = `${RANKING} opt-in`;
const OPT_OUT = `${RANKING} opt-out`;
const MAX_COMMAND_ATTEMPTS = 3;

interface Command {
  id: string;
  userId: string;
  channel: string;
  command: string;
}

/** Fluxer commands use the same table creator identity and ledger as the web app. */
export class PokerBot {
  private readonly config: Config;
  private readonly fluxer: Fluxer;
  private readonly tables: Tables;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private readonly onNotMember: (userId: string) => void;
  private readonly leaderboard: PokerLeaderboard;
  private readonly perUser = new RateLimiter(6, 5);
  private readonly global = new RateLimiter(30, 12, 1);
  private gateway: FluxerGateway | undefined;
  // Ordered dispatch means only the failed head of the stream can be awaiting replay.
  private retry?: { id: string; attempts: number };
  private stopped = false;

  constructor(
    config: Config,
    db: DatabaseSync,
    fluxer: Fluxer,
    tables: Tables,
    now: () => number,
    warn: (message: string) => void,
    onNotMember: (userId: string) => void,
  ) {
    this.config = config;
    this.fluxer = fluxer;
    this.tables = tables;
    this.now = now;
    this.warn = warn;
    this.onNotMember = onNotMember;
    this.leaderboard = new PokerLeaderboard(db, `${config.fluxerOrigin}|${config.guildId}|${config.channelId ?? ''}`);
  }

  start(): void {
    if (!this.config.botCommands || this.gateway || this.stopped) return;
    if (!this.fluxer.gateway) {
      this.warn('Fluxer command Gateway is unavailable; web play remains enabled.');
      return;
    }
    this.gateway = new FluxerGateway(
      this.fluxer.gateway,
      this.config.botToken,
      (data) => this.receive(data),
      () => this.warn('Fluxer command Gateway disconnected; web play remains enabled.'),
      (data) => {
        // Withdraw immediately, even during a multi-post reply. Keep the confirmation and ACK in sequence.
        const entry = this.parseCommand(data);
        if (entry?.command === OPT_OUT) this.leaderboard.setOptIn(entry.userId, false, entry.id);
      },
    );
    this.gateway.start();
  }

  stop(): void {
    this.stopped = true;
    this.gateway?.stop();
  }

  private parseCommand(data: unknown): Command | undefined {
    if (this.stopped || !this.config.botCommands || !isRecord(data) || data.guild_id !== this.config.guildId) return;
    const { id, channel_id: channel, content, author, type, flags } = data;
    if (
      typeof id !== 'string' ||
      !SNOWFLAKE.test(id) ||
      typeof channel !== 'string' ||
      !SNOWFLAKE.test(channel) ||
      typeof content !== 'string' ||
      (type !== 0 && type !== 19) ||
      data.webhook_id != null ||
      (typeof flags === 'number' && (flags & (1 << 1)) !== 0) ||
      !isRecord(author) ||
      author.bot === true ||
      author.system === true ||
      typeof author.id !== 'string' ||
      !SNOWFLAKE.test(author.id)
    )
      return;
    const command = content.trim().toLowerCase();
    if (
      command !== ROOM &&
      (channel !== this.config.channelId || (command !== RANKING && command !== OPT_IN && command !== OPT_OUT))
    )
      return;
    return { id, userId: author.id, channel, command };
  }

  async receive(data: unknown): Promise<void> {
    const entry = this.parseCommand(data);
    if (!entry) return;
    const { id, userId, command } = entry;
    const attempts = this.retry?.id === id ? this.retry.attempts : 0;
    if (command === OPT_OUT && !this.leaderboard.setOptIn(userId, false, id) && !this.leaderboard.isCurrent(userId, id))
      return;
    const now = this.now();
    if (!attempts && (this.perUser.take(userId, now) || this.global.take('all', now))) return;
    try {
      await this.execute(entry, attempts > 0);
      if (this.retry?.id === id) this.retry = undefined;
    } catch (error) {
      if (attempts + 1 >= MAX_COMMAND_ATTEMPTS) {
        this.retry = undefined;
        this.warn('A Fluxer poker command failed repeatedly; skipping it to continue processing commands.');
        return;
      }
      this.retry = { id, attempts: attempts + 1 };
      this.warn('A Fluxer poker command could not be completed; requesting replay.');
      throw error;
    }
  }

  private async execute({ id, userId, channel, command }: Command, retry: boolean): Promise<void> {
    if (command === OPT_OUT) {
      await this.fluxer.checkPostChannel(channel);
      if (!this.stopped && this.leaderboard.isCurrent(userId, id))
        await this.fluxer.postMessage(
          channel,
          'Opted out of future leaderboard replies. Previously posted messages do not change.',
          id,
        );
      return;
    }
    let member: Member;
    try {
      member = await this.fluxer.member(userId);
    } catch (error) {
      if (error instanceof Problem && error.code === 'not-member') {
        this.onNotMember(userId);
        return;
      }
      throw error;
    }
    if (this.stopped) return;
    if (command === ROOM) {
      await this.createRoom(member, id, channel);
      return;
    }

    await this.fluxer.checkPostChannel(channel);
    if (this.stopped) return;
    if (command === OPT_IN) {
      if (!this.leaderboard.setOptIn(member.id, true, id) && !(retry && this.leaderboard.isCurrent(member.id, id)))
        return;
      await this.fluxer.postMessage(
        channel,
        'Opted in. Future leaderboard replies can show your name and recorded cash totals here. Use `!pokerleaderboard opt-out` to stop sharing.',
        id,
      );
      return;
    }
    await this.leaderboard.reply(id, async (content, nonce) => {
      await this.fluxer.postMessage(channel, content, nonce);
      return !this.stopped;
    });
  }

  private async createRoom(member: Member, messageId: string, channel: string): Promise<void> {
    if (this.tables.hasBotRoom(messageId)) return;
    let dm: string | undefined;
    try {
      dm = await this.fluxer.openDirectMessage(member.id);
      if (this.stopped) return;
      const room = this.tables.createFromMessage(member, messageId);
      if (!room) return;
      const { publicOrigin } = this.config;
      await this.fluxer.postMessage(
        dm,
        `You are the Table master. Sign in as the Fluxer account that requested the table.\n` +
          `Table master (keep private): ${publicOrigin}/tables/${room.tableId}/manage\n` +
          `Player invite (share with players): ${publicOrigin}/join/${room.tableId}#${room.invite}`,
        messageId,
      );
    } catch (error) {
      if (this.stopped) return;
      if (dm && error instanceof Problem && error.code === 'too-many-tables') {
        await this.fluxer.postMessage(
          dm,
          `${error.message} Close a table in Poker Night before creating another.`,
          messageId,
        );
        return;
      }
      await this.fluxer.postMessage(
        channel,
        'Poker Night could not confirm a direct message. Check your DMs and allow messages from the bot, or open Poker Night in your browser. No invite will be posted here.',
        messageId,
      );
    }
  }
}

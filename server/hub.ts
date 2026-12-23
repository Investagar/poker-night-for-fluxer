import type { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from './protocol.ts';

export interface Connection {
  socket: WebSocket;
  tableId: string;
  userId: string;
  sessionHash: string;
  expiresAt: number;
  alive: boolean;
}

const HEARTBEAT_MS = 25_000;

/** Live table sockets. Connection state is transient: closing a socket never touches seats. */
export class Hub {
  private readonly tables = new Map<string, Set<Connection>>();
  private readonly pendingSnapshots = new Set<Connection>();
  private readonly view: (tableId: string, userId: string, connected: Set<string>) => unknown;
  private readonly canView: (connection: Connection) => true | Promise<boolean>;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  onError: (error: unknown) => void = () => {};
  onPresence: (tableId: string, connected: Set<string>) => void = () => {};

  constructor(
    view: (tableId: string, userId: string, connected: Set<string>) => unknown,
    now: () => number,
    canView: (connection: Connection) => true | Promise<boolean>,
  ) {
    this.view = view;
    this.now = now;
    this.canView = canView;
  }

  start(): void {
    this.timer = setInterval(() => {
      for (const connections of this.tables.values()) {
        for (const connection of connections) {
          if (!this.active(connection)) continue;
          if (!connection.alive) {
            connection.socket.terminate();
            continue;
          }
          connection.alive = false;
          connection.socket.ping();
          this.send(connection, { v: PROTOCOL_VERSION, type: 'tick', serverNow: this.now() });
        }
      }
    }, HEARTBEAT_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopping = true;
    clearInterval(this.timer);
    for (const connections of this.tables.values())
      for (const connection of connections) connection.socket.close(1001, 'Server restarting');
    this.tables.clear();
  }

  add(connection: Connection): void {
    const connections = this.tables.get(connection.tableId) ?? new Set();
    this.tables.set(connection.tableId, connections);
    const wasConnected = this.connected(connection.tableId).has(connection.userId);
    connections.add(connection);
    const expiry = setTimeout(
      () => connection.socket.close(4001, 'signed-out'),
      Math.max(0, connection.expiresAt - this.now()),
    );
    expiry.unref();
    connection.socket.on('pong', () => {
      connection.alive = true;
    });
    connection.socket.on('close', () => {
      clearTimeout(expiry);
      if (this.stopping) return;
      connections.delete(connection);
      if (!connections.size) this.tables.delete(connection.tableId);
      const connected = this.connected(connection.tableId);
      if (!connected.has(connection.userId)) {
        this.onPresence(connection.tableId, connected);
        this.broadcast(connection.tableId);
      }
    });
    const connected = this.connected(connection.tableId);
    if (wasConnected) this.snapshot(connection, connected);
    else {
      this.onPresence(connection.tableId, connected);
      this.broadcast(connection.tableId);
    }
  }

  connected(tableId: string): Set<string> {
    const connected = new Set<string>();
    const now = this.now();
    for (const connection of this.tables.get(tableId) ?? []) {
      if (connection.socket.readyState === connection.socket.OPEN && connection.expiresAt > now)
        connected.add(connection.userId);
    }
    return connected;
  }

  private active(connection: Connection): boolean {
    if (connection.socket.readyState !== connection.socket.OPEN) return false;
    if (connection.expiresAt > this.now()) return true;
    connection.socket.close(4001, 'signed-out');
    return false;
  }

  send(connection: Connection, message: unknown): void {
    if (this.active(connection)) connection.socket.send(JSON.stringify(message));
  }

  private snapshot(connection: Connection, connected: Set<string>): void {
    if (!this.active(connection) || this.pendingSnapshots.has(connection)) return;
    const allowed = this.canView(connection);
    if (allowed === true) {
      this.send(connection, this.view(connection.tableId, connection.userId, connected));
      return;
    }
    // Coalesce changes during membership I/O and render only the latest authorized state.
    this.pendingSnapshots.add(connection);
    void allowed
      .then((ok) => {
        this.pendingSnapshots.delete(connection);
        if (ok && this.active(connection)) {
          const { tableId, userId } = connection;
          this.send(connection, this.view(tableId, userId, this.connected(tableId)));
        }
      })
      .catch((error: unknown) => {
        this.pendingSnapshots.delete(connection);
        if (!this.active(connection)) return;
        this.onError(error);
        connection.socket.close(1011, 'internal');
      });
  }

  broadcast(tableId: string): void {
    const connected = this.connected(tableId);
    for (const connection of this.tables.get(tableId) ?? []) this.snapshot(connection, connected);
  }

  close(predicate: (connection: Connection) => boolean, code: number, reason: string): void {
    for (const connections of this.tables.values()) {
      for (const connection of connections) if (predicate(connection)) connection.socket.close(code, reason);
    }
  }
}

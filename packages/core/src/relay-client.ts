import { verifyEvent } from './crypto.js';
import type { NostrEvent, NostrFilter } from './types.js';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener?(type: string, listener: (ev: any) => void): void;
  on?(type: string, listener: (...args: any[]) => void): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export type RelayStatus = 'connecting' | 'connected' | 'disconnected';

interface ActiveSub {
  id: string;
  filters: NostrFilter[];
  onEvent: (event: NostrEvent, relayUrl: string) => void;
  onEose?: (relayUrl: string) => void;
}

interface PendingPublish {
  resolve: (ok: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

export class RelayPool {
  private readonly wsCtor: WebSocketConstructor;
  private readonly sockets = new Map<string, WebSocketLike>();
  private readonly statuses = new Map<string, RelayStatus>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly subs = new Map<string, ActiveSub>();
  private readonly seenEvents = new Set<string>();
  private readonly pendingPublishes = new Map<string, PendingPublish>();
  private readonly statusListeners = new Set<(statuses: Record<string, RelayStatus>) => void>();
  private closed = false;
  private subCounter = 0;

  constructor(relayUrls: string[], wsCtor?: WebSocketConstructor) {
    const resolved = wsCtor ?? (globalThis.WebSocket as unknown as WebSocketConstructor);
    if (!resolved) {
      throw new Error('No WebSocket constructor available; pass one to RelayPool');
    }
    this.wsCtor = resolved;
    for (const url of relayUrls) {
      this.addRelay(url);
    }
  }

  addRelay(url: string): void {
    const normalized = url.trim();
    if (!normalized || this.statuses.has(normalized)) return;
    this.statuses.set(normalized, 'disconnected');
    this.connectRelay(normalized);
  }

  getStatuses(): Record<string, RelayStatus> {
    return Object.fromEntries(this.statuses.entries());
  }

  onStatusChange(listener: (statuses: Record<string, RelayStatus>) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.getStatuses());
    return () => this.statusListeners.delete(listener);
  }

  private emitStatus(): void {
    const snap = this.getStatuses();
    for (const fn of this.statusListeners) {
      fn(snap);
    }
  }

  private connectRelay(url: string): void {
    if (this.closed) return;
    this.statuses.set(url, 'connecting');
    this.emitStatus();

    const ws = new this.wsCtor(url);
    this.sockets.set(url, ws);

    const handleOpen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      this.reconnectAttempts.set(url, 0);
      this.statuses.set(url, 'connected');
      this.emitStatus();
      // Re-send all active subscriptions
      for (const sub of this.subs.values()) {
        this.sendToSocket(ws, ['REQ', sub.id, ...sub.filters]);
      }
    };

    const handleMessage = (raw: string) => {
      try {
        const msg = JSON.parse(raw) as unknown[];
        if (!Array.isArray(msg)) return;
        const type = msg[0];
        if (type === 'EVENT' && typeof msg[1] === 'string' && msg[2]) {
          const subId = msg[1];
          const event = msg[2] as NostrEvent;
          if (!verifyEvent(event)) return;
          const sub = this.subs.get(subId);
          if (!sub) return;
          const dedupKey = `${subId}:${event.id}`;
          if (this.seenEvents.has(dedupKey)) return;
          this.seenEvents.add(dedupKey);
          sub.onEvent(event, url);
        } else if (type === 'EOSE' && typeof msg[1] === 'string') {
          this.subs.get(msg[1])?.onEose?.(url);
        } else if (type === 'OK' && typeof msg[1] === 'string') {
          const key = `${url}:${msg[1]}`;
          const pending = this.pendingPublishes.get(key);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingPublishes.delete(key);
            pending.resolve(Boolean(msg[2]));
          }
        }
      } catch {
        // Ignore malformed relay frames
      }
    };

    const handleClose = () => {
      this.sockets.delete(url);
      this.statuses.set(url, 'disconnected');
      this.emitStatus();
      if (!this.closed) {
        const attempt = (this.reconnectAttempts.get(url) ?? 0) + 1;
        this.reconnectAttempts.set(url, attempt);
        const delayMs = Math.min(10000, 500 * Math.pow(2, Math.min(attempt, 5)));
        const timer = setTimeout(() => this.connectRelay(url), delayMs);
        this.reconnectTimers.set(url, timer);
      }
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', handleOpen);
      ws.addEventListener('message', (ev: { data: unknown }) => {
        const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
        handleMessage(text);
      });
      ws.addEventListener('close', handleClose);
      ws.addEventListener('error', () => {
        // close event will trigger reconnect
      });
    } else if (typeof ws.on === 'function') {
      ws.on('open', handleOpen);
      ws.on('message', (data: { toString(): string }) => handleMessage(data.toString()));
      ws.on('close', handleClose);
      ws.on('error', () => {
        // close event will trigger reconnect
      });
    }
  }

  private sendToSocket(ws: WebSocketLike | undefined, payload: unknown[]): boolean {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  async waitUntilConnected(timeoutMs = 5000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (const status of this.statuses.values()) {
        if (status === 'connected') return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  async publish(event: NostrEvent, timeoutMs = 4000): Promise<Record<string, boolean>> {
    if (!verifyEvent(event)) {
      throw new Error('Refusing to publish event with invalid signature');
    }
    const urls = Array.from(this.statuses.keys());
    const results: Record<string, boolean> = {};

    await Promise.all(
      urls.map(
        (url) =>
          new Promise<void>((resolve) => {
            const ws = this.sockets.get(url);
            if (!this.sendToSocket(ws, ['EVENT', event])) {
              results[url] = false;
              resolve();
              return;
            }
            const key = `${url}:${event.id}`;
            const timer = setTimeout(() => {
              this.pendingPublishes.delete(key);
              results[url] = false;
              resolve();
            }, timeoutMs);
            this.pendingPublishes.set(key, {
              timer,
              resolve: (ok) => {
                results[url] = ok;
                resolve();
              },
            });
          }),
      ),
    );
    return results;
  }

  subscribe(
    filters: NostrFilter[],
    onEvent: (event: NostrEvent, relayUrl: string) => void,
    onEose?: (relayUrl: string) => void,
  ): () => void {
    const id = `docp-${++this.subCounter}`;
    const sub: ActiveSub = { id, filters, onEvent, onEose };
    this.subs.set(id, sub);
    for (const ws of this.sockets.values()) {
      this.sendToSocket(ws, ['REQ', id, ...filters]);
    }
    return () => {
      this.subs.delete(id);
      for (const ws of this.sockets.values()) {
        this.sendToSocket(ws, ['CLOSE', id]);
      }
    };
  }

  close(): void {
    this.closed = true;
    for (const t of this.reconnectTimers.values()) clearTimeout(t);
    this.reconnectTimers.clear();
    for (const p of this.pendingPublishes.values()) {
      clearTimeout(p.timer);
      p.resolve(false);
    }
    this.pendingPublishes.clear();
    for (const ws of this.sockets.values()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
  }
}

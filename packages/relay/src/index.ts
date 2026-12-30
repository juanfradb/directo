import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { verifyEvent, type NostrEvent, type NostrFilter } from '@directo/core';

export interface DirectoRelayOptions {
  port?: number;
  host?: string;
  storagePath?: string;
  name?: string;
  description?: string;
  maxEvents?: number;
  maxMessageBytes?: number;
  maxEventsPerMinutePerClient?: number;
}

interface ClientSub {
  subId: string;
  filters: NostrFilter[];
}

function getTagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find((t) => t[0] === name)?.[1];
}

function isExpired(event: NostrEvent, nowSec: number): boolean {
  const exp = getTagValue(event, 'expiration');
  if (!exp) return false;
  const ts = Number(exp);
  return Number.isFinite(ts) && ts > 0 && ts <= nowSec;
}

export function matchesFilter(event: NostrEvent, filter: NostrFilter): boolean {
  if (filter.ids?.length && !filter.ids.includes(event.id)) return false;
  if (filter.authors?.length && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds?.length && !filter.kinds.includes(event.kind)) return false;
  if (typeof filter.since === 'number' && event.created_at < filter.since) return false;
  if (typeof filter.until === 'number' && event.created_at > filter.until) return false;

  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(values) || values.length === 0) continue;
    const tagName = key.slice(1);
    const hasMatch = event.tags.some((t) => t[0] === tagName && typeof t[1] === 'string' && values.includes(t[1]));
    if (!hasMatch) return false;
  }
  return true;
}

export function matchesAnyFilter(event: NostrEvent, filters: NostrFilter[]): boolean {
  return filters.some((f) => matchesFilter(event, f));
}

export class DirectoRelay {
  private readonly options: Required<Omit<DirectoRelayOptions, 'storagePath'>> & { storagePath?: string };
  private readonly events = new Map<string, NostrEvent>();
  private readonly addressableIndex = new Map<string, string>(); // key -> eventId
  private readonly clients = new Map<WebSocket, Map<string, ClientSub>>();
  private readonly clientRates = new Map<WebSocket, { windowStartMs: number; count: number }>();
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;

  constructor(options: DirectoRelayOptions = {}) {
    this.options = {
      port: options.port ?? 7777,
      host: options.host ?? '127.0.0.1',
      storagePath: options.storagePath,
      name: options.name ?? 'Directo Sovereign Community Relay',
      description:
        options.description ??
        'Zero-intermediary NIP-01 Nostr relay supporting DOCP-1 peer-to-peer local coordination & portable reputation.',
      maxEvents: options.maxEvents ?? 20000,
      maxMessageBytes: options.maxMessageBytes ?? 65536,
      maxEventsPerMinutePerClient: options.maxEventsPerMinutePerClient ?? 120,
    };
    this.loadFromDisk();
  }

  get url(): string {
    return `ws://${this.options.host}:${this.boundPort}`;
  }

  get port(): number {
    return this.boundPort;
  }

  get eventCount(): number {
    return this.events.size;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private loadFromDisk(): void {
    if (!this.options.storagePath || !fs.existsSync(this.options.storagePath)) return;
    const lines = fs.readFileSync(this.options.storagePath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const ev = JSON.parse(trimmed) as NostrEvent;
        if (verifyEvent(ev)) {
          this.storeEvent(ev, false);
        }
      } catch {
        // skip corrupted line
      }
    }
  }

  private appendToDisk(event: NostrEvent): void {
    if (!this.options.storagePath) return;
    const dir = path.dirname(this.options.storagePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(this.options.storagePath, JSON.stringify(event) + '\n', 'utf8');
  }

  private storeEvent(event: NostrEvent, persist = true): { stored: boolean; reason: string } {
    const nowSec = Math.floor(Date.now() / 1000);
    if (isExpired(event, nowSec)) {
      return { stored: false, reason: 'invalid: event expired' };
    }
    if (this.events.has(event.id)) {
      return { stored: true, reason: 'duplicate: already have this event' };
    }

    // Addressable (30000-39999) or Replaceable (0, 3, 10000-19999)
    let replaceKey: string | null = null;
    if (event.kind >= 30000 && event.kind < 40000) {
      const dTag = getTagValue(event, 'd') ?? '';
      replaceKey = `${event.kind}:${event.pubkey}:${dTag}`;
    } else if (event.kind === 0 || event.kind === 3 || (event.kind >= 10000 && event.kind < 20000)) {
      replaceKey = `${event.kind}:${event.pubkey}`;
    }

    if (replaceKey) {
      const existingId = this.addressableIndex.get(replaceKey);
      if (existingId) {
        const existing = this.events.get(existingId);
        if (
          existing &&
          (existing.created_at > event.created_at ||
            (existing.created_at === event.created_at && existing.id < event.id))
        ) {
          return { stored: true, reason: 'duplicate: newer replaceable event exists' };
        }
        this.events.delete(existingId);
      }
      this.addressableIndex.set(replaceKey, event.id);
    }

    this.events.set(event.id, event);
    if (this.events.size > this.options.maxEvents) {
      const oldestKey = this.events.keys().next().value;
      if (oldestKey) this.events.delete(oldestKey);
    }

    if (persist) {
      this.appendToDisk(event);
    }
    return { stored: true, reason: '' };
  }

  query(filters: NostrFilter[]): NostrEvent[] {
    const nowSec = Math.floor(Date.now() / 1000);
    const matched = new Map<string, NostrEvent>();

    for (const filter of filters) {
      const hits: NostrEvent[] = [];
      for (const ev of this.events.values()) {
        if (isExpired(ev, nowSec)) continue;
        if (matchesFilter(ev, filter)) {
          hits.push(ev);
        }
      }
      hits.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
      const limited = typeof filter.limit === 'number' && filter.limit >= 0 ? hits.slice(0, filter.limit) : hits;
      for (const ev of limited) {
        matched.set(ev.id, ev);
      }
    }

    return Array.from(matched.values()).sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  }

  async start(): Promise<string> {
    if (this.server) return this.url;

    this.server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.headers.accept?.includes('application/nostr+json')) {
        res.writeHead(200, { 'Content-Type': 'application/nostr+json' });
        res.end(
          JSON.stringify({
            name: this.options.name,
            description: this.options.description,
            software: 'https://github.com/directo-protocol/directo',
            version: '0.1.0',
            supported_nips: [1, 11, 40, 44],
            directo_protocol: 'docp-1',
          }),
        );
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            name: this.options.name,
            events: this.events.size,
            clients: this.clients.size,
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`${this.options.name}\nConnect via WebSocket (NIP-01 / DOCP-1): ${this.url}\n`);
    });

    this.wss = new WebSocketServer({ server: this.server, maxPayload: this.options.maxMessageBytes });
    this.wss.on('connection', (ws) => {
      const subs = new Map<string, ClientSub>();
      this.clients.set(ws, subs);
      this.clientRates.set(ws, { windowStartMs: Date.now(), count: 0 });

      ws.on('message', (raw) => {
        const text = raw.toString();
        if (Buffer.byteLength(text, 'utf8') > this.options.maxMessageBytes) {
          this.send(ws, ['NOTICE', 'message exceeds max size limit']);
          return;
        }
        this.handleClientMessage(ws, subs, text);
      });

      ws.on('close', () => {
        this.clients.delete(ws);
        this.clientRates.delete(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.options.port, this.options.host, () => {
        const addr = this.server!.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.options.port;
        resolve();
      });
    });

    return this.url;
  }

  private send(ws: WebSocket, payload: unknown[]): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private handleClientMessage(ws: WebSocket, subs: Map<string, ClientSub>, raw: string): void {
    let msg: unknown[];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('Expected JSON array');
      msg = parsed;
    } catch {
      this.send(ws, ['NOTICE', 'invalid JSON message']);
      return;
    }

    const type = msg[0];
    if (type === 'EVENT') {
      const event = msg[1] as NostrEvent;
      if (!event || typeof event.id !== 'string') {
        this.send(ws, ['NOTICE', 'missing event']);
        return;
      }
      const nowMs = Date.now();
      const rate = this.clientRates.get(ws) ?? { windowStartMs: nowMs, count: 0 };
      if (nowMs - rate.windowStartMs >= 60_000) {
        rate.windowStartMs = nowMs;
        rate.count = 0;
      }
      if (rate.count >= this.options.maxEventsPerMinutePerClient) {
        this.send(ws, ['OK', event.id, false, 'rate-limited: too many events per minute']);
        return;
      }
      rate.count += 1;
      this.clientRates.set(ws, rate);

      if (!verifyEvent(event)) {
        this.send(ws, ['OK', event.id, false, 'invalid: event signature verification failed']);
        return;
      }
      const { stored, reason } = this.storeEvent(event, true);
      this.send(ws, ['OK', event.id, stored, reason]);
      if (stored && !reason.startsWith('duplicate:')) {
        for (const [clientWs, clientSubs] of this.clients.entries()) {
          for (const sub of clientSubs.values()) {
            if (matchesAnyFilter(event, sub.filters)) {
              this.send(clientWs, ['EVENT', sub.subId, event]);
            }
          }
        }
      }
      return;
    }

    if (type === 'REQ') {
      const subId = msg[1];
      if (typeof subId !== 'string' || !subId) {
        this.send(ws, ['NOTICE', 'REQ missing subscription id']);
        return;
      }
      const filters = msg.slice(2).filter((f): f is NostrFilter => typeof f === 'object' && f !== null);
      subs.set(subId, { subId, filters });
      const results = this.query(filters);
      for (const ev of results) {
        this.send(ws, ['EVENT', subId, ev]);
      }
      this.send(ws, ['EOSE', subId]);
      return;
    }

    if (type === 'CLOSE') {
      const subId = msg[1];
      if (typeof subId === 'string') {
        subs.delete(subId);
      }
      return;
    }

    this.send(ws, ['NOTICE', `unsupported message type: ${String(type)}`]);
  }

  async stop(): Promise<void> {
    for (const ws of this.clients.keys()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }
}

# Self-Hosting a Sovereign Neighborhood or Cooperative Relay

Any driver cooperative, neighborhood group, or local merchant network can run its own sovereign **Directo Relay** in under 60 seconds on a $4 VPS, Raspberry Pi, or local LAN machine.

Because Directo speaks standard **NIP-01 Nostr**, users can connect simultaneously to:
- Your sovereign community relay (`wss://relay.your-coop.org`) for instant low-latency local matching and full data sovereignty, **and**
- Verified public Nostr relays (`wss://nostr.bitcoiner.social`, `wss://relay.damus.io`, `wss://relay.primal.net`, `wss://nos.lol`) for unstoppable global fallback.

---

## Option 1: Docker Compose (Recommended)

```bash
git clone https://github.com/juanfradb/directo.git
cd directo
docker compose up -d
```

Check health & NIP-11 relay info:
```bash
curl -s http://127.0.0.1:7777/health
curl -s -H "Accept: application/nostr+json" http://127.0.0.1:7777/
```

Put Caddy or Nginx in front with TLS (`wss://relay.your-coop.org`) so mobile browsers on HTTPS can connect directly:
```caddyfile
relay.your-coop.org {
    reverse_proxy 127.0.0.1:7777
}
```

---

## Option 2: systemd on Linux / Raspberry Pi

```bash
git clone https://github.com/juanfradb/directo.git /opt/directo
cd /opt/directo
npm ci
npm run build -w @directo/core && npm run build -w @directo/relay
sudo mkdir -p /var/lib/directo
sudo cp deploy/directo-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now directo-relay
```

---

## Built-in Protections

- **BIP-340 Schnorr Verification:** Every incoming event is cryptographically verified; forged events are rejected.
- **Payload Size Cap:** Enforces a 64 KiB maximum WebSocket frame size by default (`maxMessageBytes`).
- **Per-Client Rate Limiting:** Defaults to 120 events/minute per socket (`maxEventsPerMinutePerClient`).
- **NIP-40 Expiration:** Expired open ride/service intents are automatically excluded from queries.
- **Zero-Dependency Persistence:** Append-only JSONL storage (`relay.jsonl`) requires no external database server.

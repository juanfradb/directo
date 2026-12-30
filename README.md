# ⚡ Directo (`DOCP-1`)

**Open peer-to-peer local coordination, progressive privacy, and portable Web-of-Trust reputation over Nostr.**  
Zero intermediaries. Zero platform commissions. Zero account lock-in.

- **Live Zero-Backend Web App (PWA):** https://juanfradb.github.io/directo/
- **Open Protocol Spec:** [`docs/SPEC.md`](./docs/SPEC.md)
- **Self-Hosting Guide (Docker / systemd):** [`docs/SELF_HOSTING.md`](./docs/SELF_HOSTING.md)

---

## Why Directo Exists

Centralized platforms (Uber, Rappi, DoorDash, TaskRabbit, MercadoLibre, Upwork) extract 15–35% rent by trapping four primitives inside a corporate database:

| Primitive | Centralized Platform | Directo (`DOCP-1`) |
| :--- | :--- | :--- |
| **Identity** | Revocable corporate account | Sovereign secp256k1 keypair (`npub`/`nsec`) |
| **Discovery** | Proprietary dispatch server | Open Nostr relays (public + self-hosted community relays) + coarse geohash cells |
| **Privacy** | Platform tracks every trip & home address | Progressive disclosure: coarse ~4.9km geohash public, exact address **NIP-44 v2 encrypted** strictly to the accepted peer |
| **Settlement** | Mandatory custodial rail | **Payment-agnostic**: cash, bank transfer/alias, Lightning, Cashu, barter |
| **Reputation** | Locked inside the app forever | **Bilateral countersigned receipts** + client-side **Personalized Web of Trust** + offline **Portable Reputation Passport** |

Directo breaks the decentralized **cold-start trap** by working with **2 people on Day 1** (scannable QR codes, direct `?peer=<npub>` links, and Trusted Circles) and scaling seamlessly to open citywide geohash coordination.

---

## Architecture

```
directo/
├── docs/SPEC.md             # Formal DOCP-1 open protocol specification (Nostr kinds 38400–38406)
├── packages/
│   ├── core/                # BIP-340 Schnorr, NIP-19, NIP-44 v2, Geohash rings, DOCP-1 events, Web-of-Trust & Passport engine
│   ├── relay/               # Zero-config sovereign NIP-01/11/40 Nostr relay with JSONL persistence
│   ├── cli/                 # Terminal client: keygen, relay, live multi-peer demo, invite URIs, offline passport verification
│   └── web/                 # Zero-backend P2P React/Vite PWA (QR invites, GPS coarse geohash, ES/EN, WoT/Passport, Nostr Wire)
└── tests/                   # End-to-end cryptographic, Sybil-resistance, and live WebSocket relay tests
```

---

## Quickstart

```bash
npm install

# Run full unit + live WebSocket P2P integration tests
npm test

# Run the live multi-peer cryptographic CLI demo (Honest 2-hop WoT Driver vs 4-sockpuppet Sybil ring)
npm run cli -- demo

# Start your own sovereign community Nostr relay (default ws://127.0.0.1:7777)
npm run relay

# Launch the interactive P2P web app (in a second terminal)
npm run web
```

---

## Protocol Overview (`DOCP-1`)

See [`docs/SPEC.md`](./docs/SPEC.md) for the complete specification.

- `38400` — Provider Capability & Availability (addressable)
- `38401` — Service / Ride Intent (addressable, coarse geohash only)
- `38402` — Provider Offer
- `38403` — Bilateral Acceptance & **NIP-44 v2 encrypted** exact pickup/dropoff + PIN
- `38404` — **NIP-44 v2 encrypted** live status updates & direct chat
- `38405` — Bilateral Completion Receipt (addressable, job commitment hash)
- `38406` — Circle Vouch / Trust Edge (addressable, revocable)

---

## License

MIT — fork it, run a relay in your neighborhood, build a driver cooperative on top, own your future.

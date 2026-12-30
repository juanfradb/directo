# Security & Threat Model (`DOCP-1`)

Directo is designed from first principles to eliminate single points of failure and corporate surveillance while keeping clear, honest boundaries about what is and is not hidden on public Nostr relays.

## Cryptographic Guarantees

1. **Identity & Event Authenticity:** Every DOCP-1 event (`38400–38406`) is signed with secp256k1 BIP-340 Schnorr signatures and verified independently by both relays (`@directo/relay`) and every client (`RelayPool`, `computeWebOfTrust`, `verifyReputationPassport`). Tampered events are rejected unconditionally.
2. **Progressive Location Privacy (NIP-44 v2):**
   - Public intents (`38401`) carry **only** a coarse precision-5 geohash (~4.9 km × 4.9 km cell) and coarse neighborhood labels.
   - Exact pickup/dropoff addresses, coordinates, pickup PINs (`38403`), live status/chat messages, circle referrals, and payment handles (`38404`) are encrypted end-to-end using **NIP-44 v2** (secp256k1 ECDH + HKDF-SHA256 + ChaCha20 + constant-time HMAC-SHA256).
   - Relays and unaccepted third-party observers cannot decrypt `38403` or `38404` payloads.
3. **Sybil-Resistant Personalized Web of Trust:**
   - Reputation is computed locally from the viewer's own public key (`ego`).
   - Fake self-review rings outside your Web of Trust receive `0.0` trust weight (`wotScore: null`) and trigger `sybilWarning` when high outside-WoT volume appears with zero trusted introducers.
   - Repeated bilateral receipts between the exact same pair decay by `1 / sqrt(k)` to prevent collusion farming.
   - Unilateral (non-countersigned) receipts never count as verified bilateral proof.

## Known Trade-offs & Operational Guidance

- **Metadata Visibility on Public Relays:** Public Nostr relays can observe which pubkeys publish intents in which coarse geohash cell and which pubkeys exchange `38402`/`38403` events. Users seeking stronger metadata privacy should run or join a trusted cooperative relay (`docs/SELF_HOSTING.md`) or connect over Tor/VPN.
- **Key Custody:** In the browser PWA, local keys are stored in `localStorage` unless you connect a **NIP-07 browser extension** (Alby, nos2x, Amber). Always back up your `nsec` or prefer a NIP-07 signer for long-term reputation keys.
- **Reporting Vulnerabilities:** Please open a private security advisory on GitHub or disclose responsibly via the repository maintainer.

# DOCP-1: Directo Open Coordination Protocol (v1)

**Status:** Draft Standard (v1.0)  
**Transport:** Nostr (NIP-01 WebSocket Relays)  
**Cryptography:** secp256k1 BIP-340 Schnorr Signatures, NIP-19 Bech32 Keys, NIP-44 v2 Authenticated Encryption  
**License:** CC0 / MIT — Open, permissionless, royalty-free.

---

## 1. Motivation & Design Principles

Centralized coordination platforms (Uber, Rappi, DoorDash, TaskRabbit, MercadoLibre, Upwork) extract 15–35% rent by bundling four primitives inside a closed database:

1. **Identity** (revocable platform accounts)
2. **Local Discovery** (proprietary matching servers)
3. **Settlement** (custodial payment rails)
4. **Reputation** (non-portable star ratings locked to the platform)

**DOCP-1** unbundles all four so individuals and local cooperatives can coordinate rides, deliveries, errands, trades, and peer services **directly with zero intermediary**:

- **Sovereign Identity:** Users own secp256k1 keypairs (`npub`/`nsec`). Nobody can ban you or seize your client network.
- **Zero-Server / Federated Relays:** Any NIP-01 Nostr relay works. Neighborhoods or driver co-ops can run a sovereign local relay (`directo-relay`) and/or federate with public Nostr relays.
- **Progressive Location Privacy:** Public intents reveal only a coarse geohash cell (~4.9 km precision-5). Exact pickup/dropoff coordinates and addresses are **NIP-44 v2 encrypted strictly to the accepted provider**.
- **Payment Freedom:** Completely payment-agnostic (`cash`, `bank_transfer`, `lightning`, `cashu`, `barter`). No forced crypto onboarding required to escape intermediaries today.
- **Cold-Start Friendly:** Works with 2 people on Day 1 via **Trusted Circles & Peer Referrals**, then scales to open citywide geohash discovery.
- **Portable, Sybil-Resistant Reputation:** Completed jobs produce **bilateral countersigned receipts** verified client-side against each viewer's personal **Web of Trust** — never a centralized rating server.

---

## 2. Event Kinds

DOCP-1 uses addressable and regular event kinds in the `38400–38406` range (zero collision with NIPs or Ridestr's `3173–3179` / `30173–30182`):

| Kind | Type | `d` Tag | Name | Privacy |
| :--- | :--- | :--- | :--- | :--- |
| `38400` | Addressable | `profile` | Provider Capability & Availability | Public (coarse geohash) |
| `38401` | Addressable | `<intentId>` | Service / Ride Intent | Public (coarse geohash) or Circle-targeted |
| `38402` | Regular | — | Provider Offer | Public quote referencing Intent |
| `38403` | Regular | — | Bilateral Acceptance & Disclosure | **NIP-44 v2 encrypted** to accepted provider |
| `38404` | Regular | — | Live Coordination / Encrypted Chat | **NIP-44 v2 encrypted** peer-to-peer |
| `38405` | Addressable | `<intentId>:<counterparty>` | Bilateral Completion Receipt | Public signed attestation (no exact address) |
| `38406` | Addressable | `<targetPubkey>` | Circle Vouch / Trust Attestation | Public signed Web-of-Trust edge |

All DOCP-1 events MUST carry `["t", "docp-1"]` for clean relay filtering and interoperability.

---

## 3. Event Schemas

### 3.1 Kind `38400` — Provider Capability & Availability
- Tags:
  - `["d", "profile"]`
  - `["t", "docp-1"]`
  - `["g", "<geohash5>"]` (coarse service zone)
  - `["c", "<category>"]` (repeatable: `ride`, `delivery`, `trade`, `errand`, `custom`)
  - `["pay", "<rail>"]` (repeatable: `cash`, `bank_transfer`, `lightning`, `cashu`, `barter`)
  - `["status", "online" | "busy" | "offline"]`
- Content (JSON):
  ```json
  {
    "name": "Martín (Auto)",
    "bio": "Viajes directos Palermo / Aeroparque / Ezeiza. 0% comisión.",
    "vehicle": "Toyota Corolla Gris",
    "baseCurrency": "ARS",
    "languages": ["es", "en"]
  }
  ```

### 3.2 Kind `38401` — Service / Ride Intent
- Tags:
  - `["d", "<intentId>"]` (random UUID/hex)
  - `["t", "docp-1"]`
  - `["c", "<category>"]`
  - `["g", "<geohash5>"]` (coarse pickup zone; NEVER exact street address)
  - `["g", "<geohash4>"]` (broader parent cell for wide-area queries)
  - `["status", "open" | "matched" | "completed" | "cancelled"]`
  - `["tier", "open" | "circle"]`
  - `["p", "<providerPubkey>"]` (optional: when targeting specific trusted providers)
  - `["expiration", "<unixSeconds>"]` (NIP-40)
- Content (JSON):
  ```json
  {
    "title": "Palermo Soho → Aeroparque",
    "description": "1 pasajero + 1 valija carry-on. Salida ahora.",
    "coarseOrigin": "Palermo Soho",
    "coarseDestination": "Aeroparque (AEP)",
    "estimatedDistanceKm": 6.2,
    "suggestedAmount": 8500,
    "currency": "ARS",
    "paymentMethods": ["cash", "bank_transfer", "lightning"]
  }
  ```

### 3.3 Kind `38402` — Provider Offer
- Tags:
  - `["t", "docp-1"]`
  - `["e", "<intentEventId>"]`
  - `["a", "38401:<requesterPubkey>:<intentId>"]`
  - `["p", "<requesterPubkey>"]`
  - `["d_intent", "<intentId>"]`
- Content (JSON):
  ```json
  {
    "intentId": "<intentId>",
    "amount": 8000,
    "currency": "ARS",
    "etaMinutes": 4,
    "paymentMethods": ["cash", "bank_transfer", "lightning"],
    "note": "Estoy a 5 cuadras sobre Santa Fe, salgo ya."
  }
  ```

### 3.4 Kind `38403` — Bilateral Acceptance & Progressive Disclosure
- Tags:
  - `["t", "docp-1"]`
  - `["e", "<offerEventId>"]`
  - `["a", "38401:<requesterPubkey>:<intentId>"]`
  - `["p", "<providerPubkey>"]`
  - `["d_intent", "<intentId>"]`
- Content: **NIP-44 v2 ciphertext** encrypted using `conversationKey(requesterPriv, providerPub)` over JSON:
  ```json
  {
    "intentId": "<intentId>",
    "offerEventId": "<offerEventId>",
    "exactPickup": { "address": "Honduras 4850, puerta verde", "lat": -34.5889, "lng": -58.4305 },
    "exactDropoff": { "address": "Aeroparque Terminal A", "lat": -34.5592, "lng": -58.4156 },
    "pickupPin": "4821",
    "chosenPaymentMethod": "bank_transfer",
    "note": "Bajo en 2 minutos con campera azul."
  }
  ```

### 3.5 Kind `38404` — Encrypted Coordination & Status Stream
- Tags: `["t", "docp-1"]`, `["d_intent", "<intentId>"]`, `["p", "<counterpartyPubkey>"]`
- Content: **NIP-44 v2 ciphertext** over JSON:
  ```json
  {
    "intentId": "<intentId>",
    "kind": "status" | "chat" | "payment_info" | "referral",
    "status": "en_route" | "arrived" | "in_progress" | "completed",
    "message": "Llegué a la esquina, balizas prendidas.",
    "referredPubkey": "<optionalHexPubkey>"
  }
  ```

### 3.6 Kind `38405` — Bilateral Completion Receipt & Portable Attestation
- Tags:
  - `["d", "<intentId>:<counterpartyPubkey>"]`
  - `["t", "docp-1"]`
  - `["d_intent", "<intentId>"]`
  - `["e", "<offerEventId>"]`
  - `["p", "<counterpartyPubkey>"]`
  - `["role", "requester" | "provider"]`
  - `["rating", "1".."5"]`
  - `["outcome", "completed" | "cancelled" | "disputed"]`
- Content (JSON):
  ```json
  {
    "intentId": "<intentId>",
    "offerEventId": "<offerEventId>",
    "category": "ride",
    "amountSettled": 8000,
    "currency": "ARS",
    "paymentMethod": "bank_transfer",
    "rating": 5,
    "tags": ["punctual", "safe", "fair_price"],
    "review": "Excelente viaje, rápido y sin vueltas.",
    "jobCommitmentHash": "<sha256(intentId|offerEventId|requester|provider)>"
  }
  ```

### 3.7 Kind `38406` — Circle Vouch / Trust Edge
- Tags:
  - `["d", "<targetPubkey>"]`
  - `["t", "docp-1"]`
  - `["p", "<targetPubkey>"]`
  - `["relation", "direct_client" | "fellow_provider" | "neighbor" | "coop_member" | "friend"]`
  - `["weight", "0.1".."1.0"]`
- Content (JSON):
  ```json
  {
    "note": "Viajo con Martín hace meses, súper confiable.",
    "revoked": false
  }
  ```

---

## 4. Personalized Web-of-Trust & Sybil Resistance

Reputation is NEVER computed by a central authority. Every client computes a **local, subjective trust score** from its own public key (`ego`):

1. **Trust Distance Propagation** (max depth 3):
   - `weight(ego) = 1.0` (hop 0)
   - Hop 1 (direct vouch `w`): `min(1.0, w * 0.85)`
   - Hop 2: `parentWeight * w * 0.55`
   - Hop 3: `parentWeight * w * 0.25`
   - Revoked vouches (`revoked: true` or weight `<= 0`) remove the edge.
2. **Bilateral Receipt Verification:**
   - Two `38405` events form a **Verified Bilateral Receipt** iff:
     - Both have valid BIP-340 Schnorr signatures.
     - Both share identical `intentId`, `offerEventId`, and `jobCommitmentHash`.
     - One has `role=requester`, the other `role=provider`, and each points `p` to the other's `pubkey`.
3. **Sybil-Ring Immunity:**
   - Reviews from keys with `trustWeight(ego -> reviewer) === 0` contribute **0** to the viewer's WoT score (displayed separately as unverified external claims).
   - Repeated bilateral receipts between the exact same pair `(reviewer, target)` decay by `1 / sqrt(k)` for the `k`-th receipt to prevent collusion amplification.
4. **Portable Reputation Passport:**
   - Any peer can export a signed JSON passport containing raw Nostr events (`profile`, `receipts`, `counterReceipts`, `vouches`) that any verifier can validate offline without trusting any relay or server.

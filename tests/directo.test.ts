import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDirectoInviteUri,
  computeWebOfTrust,
  createAcceptanceEvent,
  createAcceptanceEventAsync,
  createCoordinationMessageEvent,
  createCoordinationMessageEventAsync,
  createIntentEvent,
  createIntentStatusUpdateEvent,
  createLocalSigner,
  createNip07Signer,
  createOfferEvent,
  createProviderProfileEvent,
  createReceiptEvent,
  createVouchEvent,
  decodeGeohash,
  decodeNpub,
  decodeNsec,
  decryptAcceptance,
  decryptAcceptanceAsync,
  decryptCoordinationMessage,
  decryptCoordinationMessageAsync,
  encodeGeohash,
  encodeNpub,
  encodeNsec,
  exportReputationPassport,
  generateKeyPair,
  geohashNeighbors,
  haversineKm,
  nip44Decrypt,
  nip44Encrypt,
  parseDirectoInviteUri,
  parseIntent,
  parseOffer,
  parseProviderProfile,
  RelayPool,
  signEvent,
  verifyEvent,
  verifyReputationPassport,
  type Nip07Provider,
  type NostrEvent,
  type WebSocketConstructor,
} from '@directo/core';
import { DirectoRelay } from '@directo/relay';

describe('@directo/core — cryptography, NIP-44 v2, and geohash privacy', () => {
  it('generates sovereign secp256k1 keypairs, NIP-19 npub/nsec, and verifies BIP-340 Schnorr signatures', () => {
    const kp = generateKeyPair();
    expect(decodeNpub(encodeNpub(kp.publicKeyHex))).toBe(kp.publicKeyHex);
    expect(decodeNsec(encodeNsec(kp.privateKeyHex))).toBe(kp.privateKeyHex);

    const ev = signEvent(
      { kind: 38401, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'docp-1']], content: 'hello' },
      kp.privateKeyHex,
    );
    expect(verifyEvent(ev)).toBe(true);

    // Tampered content must fail verification
    expect(verifyEvent({ ...ev, content: 'tampered' })).toBe(false);
    // Tampered signature must fail verification
    expect(verifyEvent({ ...ev, sig: '00'.repeat(64) })).toBe(false);
  });

  it('encrypts and authenticates NIP-44 v2 payloads strictly between sender and recipient', () => {
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const eve = generateKeyPair();

    const secret = JSON.stringify({ address: 'Honduras 4850, puerta verde', pin: '4821' });
    const ciphertext = nip44Encrypt(secret, alice.privateKeyHex, bob.publicKeyHex);

    expect(ciphertext).not.toContain('Honduras');
    expect(nip44Decrypt(ciphertext, bob.privateKeyHex, alice.publicKeyHex)).toBe(secret);
    // Sender can also decrypt their own sent message using recipient's pubkey
    expect(nip44Decrypt(ciphertext, alice.privateKeyHex, bob.publicKeyHex)).toBe(secret);
    // Eavesdropper cannot decrypt
    expect(() => nip44Decrypt(ciphertext, eve.privateKeyHex, alice.publicKeyHex)).toThrow();
  });

  it('encodes coarse geohashes and computes 9-cell boundary-safe neighborhoods', () => {
    const geo = encodeGeohash(-34.5889, -58.4305, 5);
    expect(geo).toHaveLength(5);
    const decoded = decodeGeohash(geo);
    expect(haversineKm({ lat: -34.5889, lng: -58.4305 }, decoded)).toBeLessThan(3.5);
    const ring = geohashNeighbors(geo);
    expect(ring).toContain(geo);
    expect(ring).toHaveLength(9);
  });

  it('builds and parses sovereign directo:// invite URIs', () => {
    const kp = generateKeyPair();
    const uri = buildDirectoInviteUri(kp.publicKeyHex, ['ws://127.0.0.1:7777', 'wss://nos.lol'], 'Martín');
    const parsed = parseDirectoInviteUri(uri);
    expect(parsed).not.toBeNull();
    expect(parsed!.pubkeyHex).toBe(kp.publicKeyHex);
    expect(parsed!.relays).toEqual(['ws://127.0.0.1:7777', 'wss://nos.lol']);
    expect(parsed!.label).toBe('Martín');
  });
});

describe('@directo/core — Personalized Web of Trust & Sybil resistance', () => {
  it('scores trusted 2-hop bilateral receipts while neutralizing Sybil self-review rings and unilateral fakes', () => {
    const rider = generateKeyPair();
    const friend = generateKeyPair();
    const honestDriver = generateKeyPair();
    const sybilDriver = generateKeyPair();
    const sybilSocks = Array.from({ length: 5 }, () => generateKeyPair());

    const events: NostrEvent[] = [
      // Rider -> Friend -> HonestDriver
      createVouchEvent({ targetPubkey: friend.publicKeyHex, relation: 'friend', weight: 1.0 }, rider.privateKeyHex),
      createVouchEvent(
        { targetPubkey: honestDriver.publicKeyHex, relation: 'direct_client', weight: 0.9 },
        friend.privateKeyHex,
      ),
      // Bilateral receipt between Friend and HonestDriver
      createReceiptEvent(
        {
          intentId: 'ride-1',
          offerEventId: 'offer-1',
          counterpartyPubkey: honestDriver.publicKeyHex,
          role: 'requester',
          category: 'ride',
          amountSettled: 8000,
          currency: 'ARS',
          paymentMethod: 'cash',
          rating: 5,
          tags: ['punctual', 'safe'],
        },
        friend.privateKeyHex,
        friend.publicKeyHex,
      ),
      createReceiptEvent(
        {
          intentId: 'ride-1',
          offerEventId: 'offer-1',
          counterpartyPubkey: friend.publicKeyHex,
          role: 'provider',
          category: 'ride',
          amountSettled: 8000,
          currency: 'ARS',
          paymentMethod: 'cash',
          rating: 5,
        },
        honestDriver.privateKeyHex,
        honestDriver.publicKeyHex,
      ),
      // Unilateral fake receipt (never countersigned by honestDriver!)
      createReceiptEvent(
        {
          intentId: 'fake-unilateral',
          offerEventId: 'fake-offer',
          counterpartyPubkey: honestDriver.publicKeyHex,
          role: 'requester',
          category: 'ride',
          amountSettled: 1,
          currency: 'ARS',
          paymentMethod: 'cash',
          rating: 1,
        },
        rider.privateKeyHex,
        rider.publicKeyHex,
      ),
    ];

    // Sybil ring: 5 sockpuppets vouching for each other & signing 5 bilateral 5-star receipts with sybilDriver
    for (let i = 0; i < sybilSocks.length; i++) {
      const sock = sybilSocks[i];
      events.push(
        createVouchEvent({ targetPubkey: sybilDriver.publicKeyHex, relation: 'direct_client', weight: 1.0 }, sock.privateKeyHex),
        createReceiptEvent(
          {
            intentId: `sybil-${i}`,
            offerEventId: `sybil-offer-${i}`,
            counterpartyPubkey: sybilDriver.publicKeyHex,
            role: 'requester',
            category: 'ride',
            amountSettled: 5000,
            currency: 'ARS',
            paymentMethod: 'cash',
            rating: 5,
          },
          sock.privateKeyHex,
          sock.publicKeyHex,
        ),
        createReceiptEvent(
          {
            intentId: `sybil-${i}`,
            offerEventId: `sybil-offer-${i}`,
            counterpartyPubkey: sock.publicKeyHex,
            role: 'provider',
            category: 'ride',
            amountSettled: 5000,
            currency: 'ARS',
            paymentMethod: 'cash',
            rating: 5,
          },
          sybilDriver.privateKeyHex,
          sybilDriver.publicKeyHex,
        ),
      );
    }

    const wot = computeWebOfTrust(rider.publicKeyHex, events);
    const honestRep = wot.reputations.get(honestDriver.publicKeyHex)!;
    const sybilRep = wot.reputations.get(sybilDriver.publicKeyHex)!;

    // Honest driver: 2 hops away, 5.0 WoT score (unilateral 1-star fake ignored!)
    expect(honestRep.trustHops).toBe(2);
    expect(honestRep.wotTrustWeight).toBeGreaterThan(0.3);
    expect(honestRep.wotScore).toBe(5);
    expect(honestRep.wotVerifiedReceiptCount).toBe(1);
    expect(honestRep.unconfirmedReceiptCount).toBe(1);
    expect(honestRep.sybilWarning).toBe(false);

    // Sybil attacker: completely neutralized despite 5 fake bilateral 5-star receipts!
    expect(sybilRep.trustHops).toBeNull();
    expect(sybilRep.wotTrustWeight).toBe(0);
    expect(sybilRep.wotScore).toBeNull();
    expect(sybilRep.wotVerifiedReceiptCount).toBe(0);
    expect(sybilRep.outsideWotReceiptCount).toBe(5);
    expect(sybilRep.sybilWarning).toBe(true);

    // Portable Reputation Passport verifies offline and rejects tampering
    const passport = exportReputationPassport(honestDriver.publicKeyHex, events);
    const verified = verifyReputationPassport(passport);
    expect(verified.valid).toBe(true);
    expect(verified.bilateralReceipts).toHaveLength(1);
    expect(verified.averageRawRating).toBe(5);

    const tamperedPassport = {
      ...passport,
      events: passport.events.map((e, idx) => (idx === 0 ? { ...e, content: 'hacked' } : e)),
    };
    expect(verifyReputationPassport(tamperedPassport).valid).toBe(false);
  });

  it('respects vouch revocation cleanly', () => {
    const a = generateKeyPair();
    const b = generateKeyPair();
    const t0 = Math.floor(Date.now() / 1000) - 10;
    const v1 = createVouchEvent({ targetPubkey: b.publicKeyHex, relation: 'friend', weight: 1.0 }, a.privateKeyHex, t0);
    const v2 = createVouchEvent(
      { targetPubkey: b.publicKeyHex, relation: 'friend', weight: 0, revoked: true },
      a.privateKeyHex,
      t0 + 5,
    );
    const wot = computeWebOfTrust(a.publicKeyHex, [v1, v2]);
    expect(wot.trustWeights.get(b.publicKeyHex)).toBeUndefined();
  });
});

describe('End-to-End Live P2P Coordination over Sovereign Nostr Relay', () => {
  it('runs a complete zero-intermediary ride flow with progressive NIP-44 disclosure and persistence', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'directo-test-'));
    const storagePath = path.join(tmpDir, 'relay.jsonl');

    const relay = new DirectoRelay({ port: 0, host: '127.0.0.1', storagePath });
    const url = await relay.start();

    const rider = generateKeyPair();
    const driver = generateKeyPair();
    const snooper = generateKeyPair();

    const riderPool = new RelayPool([url], WebSocket as unknown as WebSocketConstructor);
    const driverPool = new RelayPool([url], WebSocket as unknown as WebSocketConstructor);
    await Promise.all([riderPool.waitUntilConnected(), driverPool.waitUntilConnected()]);

    const driverInbox: NostrEvent[] = [];
    const riderInbox: NostrEvent[] = [];

    const geo = encodeGeohash(-34.5889, -58.4305, 5);
    driverPool.subscribe([{ '#t': ['docp-1'], '#g': geohashNeighbors(geo) }], (ev) => driverInbox.push(ev));
    driverPool.subscribe([{ '#t': ['docp-1'], '#p': [driver.publicKeyHex] }], (ev) => driverInbox.push(ev));
    riderPool.subscribe([{ '#t': ['docp-1'], '#p': [rider.publicKeyHex] }], (ev) => riderInbox.push(ev));

    // 1. Driver publishes profile
    const profileEv = createProviderProfileEvent(
      {
        name: 'Laura Directo',
        bio: 'Sin intermediarios',
        categories: ['ride'],
        paymentMethods: ['cash', 'lightning'],
        geohash: geo,
        status: 'online',
        baseCurrency: 'ARS',
      },
      driver.privateKeyHex,
    );
    const pubProfileRes = await driverPool.publish(profileEv);
    expect(pubProfileRes[url]).toBe(true);
    expect(parseProviderProfile(profileEv)?.name).toBe('Laura Directo');

    // 2. Rider publishes coarse intent
    const intentEv = createIntentEvent(
      {
        category: 'ride',
        geohash: geo,
        title: 'Palermo → Retiro',
        description: 'Direct ride',
        coarseOrigin: 'Palermo',
        coarseDestination: 'Retiro',
        suggestedAmount: 6500,
        currency: 'ARS',
        paymentMethods: ['cash', 'lightning'],
      },
      rider.privateKeyHex,
    );
    await riderPool.publish(intentEv);
    await new Promise((r) => setTimeout(r, 80));

    const receivedIntent = driverInbox.map(parseIntent).find(Boolean);
    expect(receivedIntent?.title).toBe('Palermo → Retiro');

    // 3. Driver sends offer
    const offerEv = createOfferEvent(
      {
        intentId: receivedIntent!.intentId,
        intentEventId: receivedIntent!.eventId,
        requesterPubkey: rider.publicKeyHex,
        amount: 6000,
        currency: 'ARS',
        etaMinutes: 3,
        paymentMethods: ['cash', 'lightning'],
      },
      driver.privateKeyHex,
    );
    await driverPool.publish(offerEv);
    await new Promise((r) => setTimeout(r, 80));

    const receivedOffer = riderInbox.map(parseOffer).find(Boolean);
    expect(receivedOffer?.amount).toBe(6000);

    // 4. Rider accepts & NIP-44 encrypts exact street address
    const acceptEv = createAcceptanceEvent(
      {
        intentId: receivedIntent!.intentId,
        offerEventId: receivedOffer!.offerEventId,
        providerPubkey: driver.publicKeyHex,
        exactPickup: { address: 'Thames 1820, timbre 2B' },
        pickupPin: '7391',
        chosenPaymentMethod: 'lightning',
      },
      rider.privateKeyHex,
      rider.publicKeyHex,
    );
    await riderPool.publish(acceptEv);
    await new Promise((r) => setTimeout(r, 80));

    const wireAccept = driverInbox.find((e) => e.id === acceptEv.id)!;
    expect(wireAccept.content).not.toContain('Thames');
    const driverDecoded = decryptAcceptance(wireAccept, driver.privateKeyHex, driver.publicKeyHex);
    expect(driverDecoded?.exactPickup.address).toBe('Thames 1820, timbre 2B');
    expect(driverDecoded?.pickupPin).toBe('7391');
    expect(decryptAcceptance(wireAccept, snooper.privateKeyHex, snooper.publicKeyHex)).toBeNull();

    // 5. Encrypted chat
    const chatEv = createCoordinationMessageEvent(
      { intentId: receivedIntent!.intentId, kind: 'status', status: 'arrived', message: 'En la puerta!' },
      rider.publicKeyHex,
      driver.privateKeyHex,
    );
    await driverPool.publish(chatEv);
    await new Promise((r) => setTimeout(r, 80));
    const decodedChat = riderInbox
      .map((e) => decryptCoordinationMessage(e, rider.privateKeyHex, rider.publicKeyHex))
      .find(Boolean);
    expect(decodedChat?.message).toBe('En la puerta!');

    // 6. Verify relay rejects forged events
    const forged: NostrEvent = { ...intentEv, content: 'forged payload' };
    const ws = new WebSocket(url);
    await new Promise<void>((res) => ws.once('open', () => res()));
    const okReply = await new Promise<unknown[]>((res) => {
      ws.once('message', (d) => res(JSON.parse(d.toString())));
      ws.send(JSON.stringify(['EVENT', forged]));
    });
    expect(okReply[0]).toBe('OK');
    expect(okReply[2]).toBe(false);
    ws.close();

    // 7. Verify JSONL persistence across relay restart
    const countBefore = relay.eventCount;
    riderPool.close();
    driverPool.close();
    await relay.stop();

    const restarted = new DirectoRelay({ port: 0, host: '127.0.0.1', storagePath });
    expect(restarted.eventCount).toBe(countBefore);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports NIP-07 external signers, intent lifecycle replacement, encrypted referrals, and payment handles', async () => {
    const relay = new DirectoRelay({ port: 0, host: '127.0.0.1' });
    const url = await relay.start();

    const riderKeys = generateKeyPair();
    const driverKeys = generateKeyPair();
    const referredDriver = generateKeyPair();

    // Mock a real NIP-07 browser extension backed by riderKeys
    const mockNip07: Nip07Provider = {
      async getPublicKey() {
        return riderKeys.publicKeyHex;
      },
      async signEvent(ev) {
        return signEvent(ev, riderKeys.privateKeyHex);
      },
      nip44: {
        async encrypt(pubkey, plaintext) {
          return nip44Encrypt(plaintext, riderKeys.privateKeyHex, pubkey);
        },
        async decrypt(pubkey, ciphertext) {
          return nip44Decrypt(ciphertext, riderKeys.privateKeyHex, pubkey);
        },
      },
    };

    const riderSigner = await createNip07Signer(mockNip07);
    const driverSigner = createLocalSigner(driverKeys.privateKeyHex);

    const geo = encodeGeohash(-34.5889, -58.4305, 5);
    const openIntent = createIntentEvent(
      {
        category: 'ride',
        geohash: geo,
        title: 'Belgrano → Aeroparque',
        description: 'Direct ride',
        coarseOrigin: 'Belgrano',
        currency: 'ARS',
        paymentMethods: ['lightning', 'bank_transfer'],
      },
      riderKeys.privateKeyHex,
    );
    const parsedOpen = parseIntent(openIntent)!;

    // Lifecycle update replaces the open intent with status=matched
    const matchedIntent = createIntentStatusUpdateEvent(parsedOpen, 'matched', riderKeys.privateKeyHex);
    const pool = new RelayPool([url], WebSocket as unknown as WebSocketConstructor);
    await pool.waitUntilConnected();
    await pool.publish(openIntent);
    await pool.publish(matchedIntent);

    const queried = relay.query([{ kinds: [38401], authors: [riderKeys.publicKeyHex] }]);
    expect(queried).toHaveLength(1);
    expect(parseIntent(queried[0])?.status).toBe('matched');

    // Async NIP-07 acceptance + decryption by local driver signer
    const acceptEv = await createAcceptanceEventAsync(
      {
        intentId: parsedOpen.intentId,
        offerEventId: 'offer-abc',
        providerPubkey: driverKeys.publicKeyHex,
        exactPickup: { address: 'Cabildo 2100' },
        pickupPin: '9912',
        chosenPaymentMethod: 'lightning',
      },
      riderSigner,
    );
    const decoded = await decryptAcceptanceAsync(acceptEv, driverSigner);
    expect(decoded?.exactPickup.address).toBe('Cabildo 2100');
    expect(decoded?.pickupPin).toBe('9912');

    // Encrypted Circle Referral & Payment Handle
    const referralEv = await createCoordinationMessageEventAsync(
      {
        intentId: parsedOpen.intentId,
        kind: 'referral',
        referredPubkey: referredDriver.publicKeyHex,
        referredName: 'Carlos (Cooperativa)',
        message: 'Estoy ocupado, te paso con Carlos de mi círculo.',
      },
      riderKeys.publicKeyHex,
      driverSigner,
    );
    const decodedRef = await decryptCoordinationMessageAsync(referralEv, riderSigner);
    expect(decodedRef?.kind).toBe('referral');
    expect(decodedRef?.referredPubkey).toBe(referredDriver.publicKeyHex);

    const payEv = await createCoordinationMessageEventAsync(
      {
        intentId: parsedOpen.intentId,
        kind: 'payment_info',
        paymentRail: 'lightning',
        paymentHandle: 'martin@directo.cash',
        message: 'Lightning address',
      },
      riderKeys.publicKeyHex,
      driverSigner,
    );
    const decodedPay = await decryptCoordinationMessageAsync(payEv, riderSigner);
    expect(decodedPay?.paymentHandle).toBe('martin@directo.cash');

    pool.close();
    await relay.stop();
  });

  it('enforces per-client rate limiting on sovereign relays', async () => {
    const relay = new DirectoRelay({ port: 0, host: '127.0.0.1', maxEventsPerMinutePerClient: 2 });
    const url = await relay.start();
    const kp = generateKeyPair();
    const pool = new RelayPool([url], WebSocket as unknown as WebSocketConstructor);
    await pool.waitUntilConnected();

    const r1 = await pool.publish(
      signEvent({ kind: 38402, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'docp-1']], content: '1' }, kp.privateKeyHex),
    );
    const r2 = await pool.publish(
      signEvent({ kind: 38402, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'docp-1']], content: '2' }, kp.privateKeyHex),
    );
    const r3 = await pool.publish(
      signEvent({ kind: 38402, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'docp-1']], content: '3' }, kp.privateKeyHex),
    );

    expect(r1[url]).toBe(true);
    expect(r2[url]).toBe(true);
    expect(r3[url]).toBe(false);

    pool.close();
    await relay.stop();
  });
});

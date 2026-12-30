#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  buildDirectoInviteUri,
  computeWebOfTrust,
  createAcceptanceEvent,
  createCoordinationMessageEvent,
  createIntentEvent,
  createOfferEvent,
  createProviderProfileEvent,
  createReceiptEvent,
  createVouchEvent,
  decryptAcceptance,
  decryptCoordinationMessage,
  DOCP_KINDS,
  encodeGeohash,
  exportReputationPassport,
  generateKeyPair,
  generatePickupPin,
  geohashNeighbors,
  parseDirectoInviteUri,
  parseIntent,
  parseOffer,
  RelayPool,
  verifyReputationPassport,
  type NostrEvent,
  type ReputationPassport,
  type WebSocketConstructor,
} from '@directo/core';
import { DirectoRelay } from '@directo/relay';

function getArg(args: string[], flag: string, fallback?: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return fallback;
}

function printHelp(): void {
  console.log(`
Directo CLI — Open Peer-to-Peer Coordination & Portable Web-of-Trust (DOCP-1)

Usage:
  directo keygen                                      Generate a sovereign Nostr identity (npub/nsec)
  directo relay [--port 7777] [--host 127.0.0.1]      Start a sovereign local/community Nostr relay
  directo demo                                        Run a live multi-peer cryptographic demo over WebSockets
  directo probe-relays [wss://...]                    Live-test Nostr relays for DOCP-1 publish & query roundtrip
  directo invite <npub|hex|uri> [--relay ws://...]    Create or parse a sovereign directo:// invite URI
  directo verify-passport <passport.json>             Verify a Portable Reputation Passport offline
`);
}

async function runDemo(): Promise<void> {
  console.log('\n╔════════════════════════════════════════════════════════════════════╗');
  console.log('║   DIRECTO — Live Sovereign P2P Coordination & Web-of-Trust Demo   ║');
  console.log('╚════════════════════════════════════════════════════════════════════╝\n');

  const relay = new DirectoRelay({ port: 0, host: '127.0.0.1' });
  const relayUrl = await relay.start();
  console.log(`[1] Sovereign Relay started locally at ${relayUrl} (zero cloud, zero intermediary)`);

  const pool = new RelayPool([relayUrl], WebSocket as unknown as WebSocketConstructor);
  await pool.waitUntilConnected();

  // Sovereign identities
  const rider = generateKeyPair();
  const friend = generateKeyPair();
  const driver = generateKeyPair();
  const observer = generateKeyPair();
  const sybilDriver = generateKeyPair();
  const sybilSocks = Array.from({ length: 4 }, () => generateKeyPair());

  const collected: NostrEvent[] = [];
  const unsub = pool.subscribe([{ '#t': ['docp-1'] }], (ev) => collected.push(ev));

  // Step 2: Driver publishes availability in Palermo, Buenos Aires (coarse geohash only)
  const palermoGeo = encodeGeohash(-34.5889, -58.4305, 5);
  const driverProfile = createProviderProfileEvent(
    {
      name: 'Martín (Toyota Corolla)',
      bio: 'Viajes directos Palermo / Aeroparque / Ezeiza. 0% comisión.',
      vehicle: 'Toyota Corolla Gris',
      categories: ['ride', 'delivery'],
      paymentMethods: ['cash', 'bank_transfer', 'lightning'],
      geohash: palermoGeo,
      status: 'online',
      baseCurrency: 'ARS',
    },
    driver.privateKeyHex,
  );
  await pool.publish(driverProfile);

  // Step 3: Trusted circle — Rider vouches for Friend, Friend vouches for Driver (2-hop WoT!)
  await pool.publish(
    createVouchEvent(
      { targetPubkey: friend.publicKeyHex, relation: 'friend', weight: 1.0, note: 'Amiga del barrio' },
      rider.privateKeyHex,
    ),
  );
  await pool.publish(
    createVouchEvent(
      { targetPubkey: driver.publicKeyHex, relation: 'direct_client', weight: 0.95, note: 'Viajo siempre con Martín' },
      friend.privateKeyHex,
    ),
  );
  console.log(`[2] Trusted Circle established: Rider → Friend → Driver (${driver.npub.slice(0, 18)}...)`);

  // Step 4: Rider publishes coarse-location ride intent (exact home address NEVER sent publicly!)
  const intentEv = createIntentEvent(
    {
      category: 'ride',
      geohash: palermoGeo,
      title: 'Palermo Soho → Aeroparque',
      description: '1 pasajero + carry-on. Salida inmediata.',
      coarseOrigin: 'Palermo Soho',
      coarseDestination: 'Aeroparque (AEP)',
      estimatedDistanceKm: 6.2,
      suggestedAmount: 8500,
      currency: 'ARS',
      paymentMethods: ['cash', 'bank_transfer', 'lightning'],
      expiresInSeconds: 1800,
    },
    rider.privateKeyHex,
  );
  await pool.publish(intentEv);
  const intent = parseIntent(intentEv)!;
  console.log(
    `[3] Rider broadcast public intent "${intent.title}" in coarse geohash ${intent.geohash} (neighbors: ${geohashNeighbors(intent.geohash).length} cells)`,
  );

  // Step 5: Honest driver & Sybil scammer both make offers
  const honestOfferEv = createOfferEvent(
    {
      intentId: intent.intentId,
      intentEventId: intent.eventId,
      requesterPubkey: rider.publicKeyHex,
      amount: 8000,
      currency: 'ARS',
      etaMinutes: 4,
      paymentMethods: ['cash', 'bank_transfer', 'lightning'],
      note: 'Estoy sobre Santa Fe, llego en 4 min.',
    },
    driver.privateKeyHex,
  );
  await pool.publish(honestOfferEv);
  const honestOffer = parseOffer(honestOfferEv)!;

  // Sybil scammer manufactures 4 fake 5-star bilateral receipts with sockpuppets
  for (let i = 0; i < sybilSocks.length; i++) {
    const sock = sybilSocks[i];
    const fakeIntentId = `sybil-job-${i}`;
    const fakeOfferId = `sybil-offer-${i}`;
    await pool.publish(
      createReceiptEvent(
        {
          intentId: fakeIntentId,
          offerEventId: fakeOfferId,
          counterpartyPubkey: sybilDriver.publicKeyHex,
          role: 'requester',
          category: 'ride',
          amountSettled: 5000,
          currency: 'ARS',
          paymentMethod: 'cash',
          rating: 5,
          review: 'Best driver ever!!',
        },
        sock.privateKeyHex,
        sock.publicKeyHex,
      ),
    );
    await pool.publish(
      createReceiptEvent(
        {
          intentId: fakeIntentId,
          offerEventId: fakeOfferId,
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
  console.log(`[4] Sybil attacker attempted to farm 4 fake 5-star bilateral receipts via sockpuppets.`);

  // Step 6: Rider accepts honest driver & reveals exact address via NIP-44 v2 encryption
  const pin = generatePickupPin();
  const acceptEv = createAcceptanceEvent(
    {
      intentId: intent.intentId,
      offerEventId: honestOffer.offerEventId,
      providerPubkey: driver.publicKeyHex,
      exactPickup: { address: 'Honduras 4850, puerta verde', lat: -34.5889, lng: -58.4305 },
      exactDropoff: { address: 'Aeroparque Terminal A', lat: -34.5592, lng: -58.4156 },
      pickupPin: pin,
      chosenPaymentMethod: 'bank_transfer',
      note: 'Bajo en 2 min con campera azul.',
    },
    rider.privateKeyHex,
    rider.publicKeyHex,
  );
  await pool.publish(acceptEv);

  const driverDecoded = decryptAcceptance(acceptEv, driver.privateKeyHex, driver.publicKeyHex);
  const observerDecoded = decryptAcceptance(acceptEv, observer.privateKeyHex, observer.publicKeyHex);
  console.log(`[5] Progressive Location Disclosure (NIP-44 v2):`);
  console.log(`    - Accepted Driver decrypts pickup: "${driverDecoded?.exactPickup.address}" (PIN ${driverDecoded?.pickupPin})`);
  console.log(`    - Relay / Third-party observer sees: ${observerDecoded === null ? 'UNDECRYPTABLE CIPHERTEXT ✓' : 'LEAKED!'}`);

  // Step 7: Encrypted live status message
  const msgEv = createCoordinationMessageEvent(
    { intentId: intent.intentId, kind: 'status', status: 'arrived', message: 'Llegué con balizas prendidas.' },
    rider.publicKeyHex,
    driver.privateKeyHex,
  );
  await pool.publish(msgEv);
  const riderMsg = decryptCoordinationMessage(msgEv, rider.privateKeyHex, rider.publicKeyHex);
  console.log(`[6] Encrypted P2P Status: Driver → Rider: "${riderMsg?.message}"`);

  // Step 8: Bilateral completion receipts
  await pool.publish(
    createReceiptEvent(
      {
        intentId: intent.intentId,
        offerEventId: honestOffer.offerEventId,
        counterpartyPubkey: driver.publicKeyHex,
        role: 'requester',
        category: 'ride',
        amountSettled: 8000,
        currency: 'ARS',
        paymentMethod: 'bank_transfer',
        rating: 5,
        tags: ['punctual', 'safe', 'fair_price'],
        review: 'Impecable y sin comisión de plataforma.',
      },
      rider.privateKeyHex,
      rider.publicKeyHex,
    ),
  );
  await pool.publish(
    createReceiptEvent(
      {
        intentId: intent.intentId,
        offerEventId: honestOffer.offerEventId,
        counterpartyPubkey: rider.publicKeyHex,
        role: 'provider',
        category: 'ride',
        amountSettled: 8000,
        currency: 'ARS',
        paymentMethod: 'bank_transfer',
        rating: 5,
        tags: ['punctual', 'trusted'],
      },
      driver.privateKeyHex,
      driver.publicKeyHex,
    ),
  );

  // Let subscription receive all events
  await new Promise((r) => setTimeout(r, 150));

  // Step 9: Compute Personalized Web-of-Trust from Rider's perspective
  const wot = computeWebOfTrust(rider.publicKeyHex, collected);
  const honestRep = wot.reputations.get(driver.publicKeyHex)!;
  const sybilRep = wot.reputations.get(sybilDriver.publicKeyHex)!;

  console.log('\n[7] Personalized Web-of-Trust Results (from Rider perspective):');
  console.log(
    `    ✓ Honest Driver:  hops=${honestRep.trustHops}, WoT trust=${honestRep.wotTrustWeight}, WoT score=${honestRep.wotScore}/5, verified=${honestRep.wotVerifiedReceiptCount}, sybilWarning=${honestRep.sybilWarning}`,
  );
  console.log(
    `    ✗ Sybil Attacker: hops=${sybilRep.trustHops}, WoT trust=${sybilRep.wotTrustWeight}, WoT score=${sybilRep.wotScore ?? 'N/A (0 trusted)'}, outsideWoT=${sybilRep.outsideWotReceiptCount}, sybilWarning=${sybilRep.sybilWarning}`,
  );

  // Step 10: Portable Reputation Passport export & offline verification
  const passport = exportReputationPassport(driver.publicKeyHex, collected);
  const verified = verifyReputationPassport(passport);
  console.log(
    `\n[8] Portable Reputation Passport for Driver: valid=${verified.valid}, signedEvents=${verified.validEventCount}, bilateralReceipts=${verified.bilateralReceipts.length}, avgRating=${verified.averageRawRating}/5`,
  );
  console.log(`    Direct invite URI: ${buildDirectoInviteUri(driver.publicKeyHex, [relayUrl], 'Martín')}\n`);

  unsub();
  pool.close();
  await relay.stop();
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === 'keygen') {
    const kp = generateKeyPair();
    console.log(JSON.stringify(kp, null, 2));
    return;
  }

  if (cmd === 'relay') {
    const port = Number(getArg(args, '--port', '7777'));
    const host = getArg(args, '--host', '127.0.0.1')!;
    const data = getArg(args, '--data', path.resolve(process.cwd(), '.directo-data/relay.jsonl'));
    const relay = new DirectoRelay({ port, host, storagePath: data });
    const url = await relay.start();
    console.log(`⚡ Directo Sovereign Relay listening on ${url} (kinds ${DOCP_KINDS.PROVIDER_PROFILE}-${DOCP_KINDS.VOUCH})`);
    process.on('SIGINT', async () => {
      await relay.stop();
      process.exit(0);
    });
    return;
  }

  if (cmd === 'demo') {
    await runDemo();
    return;
  }

  if (cmd === 'probe-relays') {
    const targets = args.length
      ? args
      : ['wss://nostr.bitcoiner.social', 'wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol'];
    const kp = generateKeyPair();
    const probeEv = createIntentEvent(
      {
        category: 'ride',
        geohash: '69y7n',
        title: 'DOCP-1 relay connectivity probe',
        description: 'Auto-expiring connectivity check',
        coarseOrigin: 'Probe',
        currency: 'USD',
        paymentMethods: ['cash'],
        expiresInSeconds: 60,
      },
      kp.privateKeyHex,
    );
    const results = await Promise.all(
      targets.map(
        (url) =>
          new Promise<{ url: string; ok: boolean; ms: number; status: string }>((resolve) => {
            const start = Date.now();
            let settled = false;
            const done = (ok: boolean, status: string) => {
              if (!settled) {
                settled = true;
                try {
                  ws.close();
                } catch {}
                resolve({ url, ok, ms: Date.now() - start, status });
              }
            };
            const timer = setTimeout(() => done(false, 'timeout'), 7000);
            const ws = new WebSocket(url);
            ws.on('error', (err) => {
              clearTimeout(timer);
              done(false, `error: ${err.message}`);
            });
            ws.on('open', () => ws.send(JSON.stringify(['EVENT', probeEv])));
            ws.on('message', (raw) => {
              try {
                const msg = JSON.parse(raw.toString()) as unknown[];
                if (msg[0] === 'OK' && msg[1] === probeEv.id) {
                  if (!msg[2]) {
                    clearTimeout(timer);
                    done(false, `rejected: ${String(msg[3] ?? '')}`);
                  } else {
                    ws.send(
                      JSON.stringify([
                        'REQ',
                        'probe',
                        { kinds: [DOCP_KINDS.INTENT], '#t': ['docp-1'], authors: [kp.publicKeyHex], limit: 2 },
                      ]),
                    );
                  }
                } else if (msg[0] === 'EVENT' && msg[1] === 'probe' && (msg[2] as NostrEvent)?.id === probeEv.id) {
                  clearTimeout(timer);
                  done(true, 'roundtrip_verified');
                } else if (msg[0] === 'EOSE' && msg[1] === 'probe') {
                  clearTimeout(timer);
                  done(false, 'not_returned');
                }
              } catch {}
            });
          }),
      ),
    );
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  if (cmd === 'invite') {
    const target = args[0];
    if (!target) {
      console.error('Usage: directo invite <npub|hex|directo://uri> [--relay ws://...]');
      process.exit(1);
    }
    if (target.startsWith('directo://') || target.startsWith('npub1')) {
      const parsed = parseDirectoInviteUri(target);
      if (!parsed) {
        console.error('Invalid invite URI or npub');
        process.exit(1);
      }
      const relayArg = getArg(args, '--relay');
      if (relayArg) {
        console.log(buildDirectoInviteUri(parsed.pubkeyHex, [relayArg], getArg(args, '--label')));
      } else {
        console.log(JSON.stringify(parsed, null, 2));
      }
    } else {
      const relayArg = getArg(args, '--relay', 'ws://127.0.0.1:7777')!;
      console.log(buildDirectoInviteUri(target, [relayArg], getArg(args, '--label')));
    }
    return;
  }

  if (cmd === 'verify-passport') {
    const filePath = args[0];
    if (!filePath || !fs.existsSync(filePath)) {
      console.error('Usage: directo verify-passport <passport.json>');
      process.exit(1);
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ReputationPassport;
    const result = verifyReputationPassport(raw);
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exit(1);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

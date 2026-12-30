import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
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
  decodeNpub,
  decryptAcceptance,
  decryptCoordinationMessage,
  DOCP_KINDS,
  DOCP_PROTOCOL_TAG,
  encodeGeohash,
  encodeNpub,
  exportReputationPassport,
  generateKeyPair,
  generatePickupPin,
  keyPairFromNsec,
  keyPairFromPrivateHex,
  parseDirectoInviteUri,
  parseIntent,
  parseOffer,
  parseProviderProfile,
  RelayPool,
  verifyReputationPassport,
  type AcceptanceDisclosure,
  type CoordinationIntent,
  type CoordinationMessage,
  type KeyPair,
  type NostrEvent,
  type PaymentMethod,
  type ProviderOffer,
  type ProviderProfile,
  type RelayStatus,
  type ReputationPassport,
  type ServiceCategory,
  type VouchRelation,
} from '@directo/core';

type TabId = 'request' | 'provide' | 'wot' | 'wire';
type Lang = 'es' | 'en';

const ALL_PAYMENTS: PaymentMethod[] = ['cash', 'bank_transfer', 'lightning', 'cashu', 'barter'];
const ALL_CATEGORIES: ServiceCategory[] = ['ride', 'delivery', 'trade', 'errand', 'custom'];

const LOCAL_RELAY = 'ws://127.0.0.1:7777';
const PUBLIC_RELAYS = ['wss://nos.lol', 'wss://relay.damus.io', 'wss://relay.primal.net'];

const STORAGE_KEY_PRIMARY = 'directo_keypair_primary_v1';
const STORAGE_KEY_SECONDARY = 'directo_keypair_secondary_v1';

const COPY = {
  en: {
    subtitle: 'Zero-intermediary local coordination, NIP-44 progressive privacy & portable Web-of-Trust reputation.',
    tabRequest: '1. Request',
    tabProvide: '2. Provide',
    tabWot: '3. Circle & Passport',
    tabWire: '4. Nostr Wire',
    seedDemo: 'Seed Live Demo',
    useGps: 'Use GPS (local only)',
    copyInvite: 'Copy Shareable Link',
    vouchInvited: 'Vouch into My Trusted Circle',
    dismiss: 'Dismiss',
    addPublicRelays: 'Add Public Nostr Relays',
    broadcastIntent: 'Broadcast Sovereign Intent (Coarse Privacy)',
    broadcastBtn: 'Sign & Broadcast Intent (Kind 38401)',
    activeIntents: 'Active Intents & Competing Offers',
    acceptBtn: 'Accept & Reveal Exact Pickup (NIP-44)',
  },
  es: {
    subtitle: 'Coordinación local sin intermediarios, privacidad progresiva NIP-44 y reputación portable Web-of-Trust.',
    tabRequest: '1. Pedir',
    tabProvide: '2. Ofrecer',
    tabWot: '3. Círculo y Pasaporte',
    tabWire: '4. Red Nostr',
    seedDemo: 'Demo en Vivo',
    useGps: 'Usar GPS (solo local)',
    copyInvite: 'Copiar Link Directo',
    vouchInvited: 'Recomendar en mi Círculo',
    dismiss: 'Cerrar',
    addPublicRelays: 'Sumar Relays Nostr Públicos',
    broadcastIntent: 'Publicar Pedido Soberano (Privacidad Progresiva)',
    broadcastBtn: 'Firmar y Publicar Pedido (Kind 38401)',
    activeIntents: 'Pedidos Activos y Ofertas Directas',
    acceptBtn: 'Aceptar y Revelar Dirección Exacta (NIP-44)',
  },
} as const;

function getDefaultRelays(): string[] {
  if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
    return [...PUBLIC_RELAYS];
  }
  return [LOCAL_RELAY];
}

function loadOrCreateKeyPair(storageKey: string): KeyPair {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) return keyPairFromPrivateHex(saved);
  } catch {
    // ignore storage errors
  }
  const fresh = generateKeyPair();
  try {
    localStorage.setItem(storageKey, fresh.privateKeyHex);
  } catch {
    // ignore
  }
  return fresh;
}

function shortKey(pubkeyHex: string): string {
  try {
    const npub = encodeNpub(pubkeyHex);
    return `${npub.slice(0, 11)}…${npub.slice(-6)}`;
  } catch {
    return pubkeyHex.slice(0, 12);
  }
}

interface IncomingInvite {
  pubkeyHex: string;
  npub: string;
  label?: string;
  relays: string[];
}

function parseUrlInvite(): IncomingInvite | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const peer = params.get('peer');
    if (!peer || !peer.startsWith('npub1')) return null;
    const pubkeyHex = decodeNpub(peer);
    return {
      pubkeyHex,
      npub: peer,
      label: params.get('label') ?? undefined,
      relays: params.getAll('relay').filter((r) => r.startsWith('ws://') || r.startsWith('wss://')),
    };
  } catch {
    return null;
  }
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() =>
    typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('es') ? 'es' : 'en',
  );
  const t = COPY[lang];

  const [primaryKey, setPrimaryKey] = useState<KeyPair>(() => loadOrCreateKeyPair(STORAGE_KEY_PRIMARY));
  const [secondaryKey] = useState<KeyPair>(() => loadOrCreateKeyPair(STORAGE_KEY_SECONDARY));
  const [activePersona, setActivePersona] = useState<'primary' | 'secondary'>('primary');
  const keyPair = activePersona === 'primary' ? primaryKey : secondaryKey;

  const [incomingInvite, setIncomingInvite] = useState<IncomingInvite | null>(() => parseUrlInvite());
  const [tab, setTab] = useState<TabId>('request');
  const [relays, setRelays] = useState<string[]>(() => {
    const base = getDefaultRelays();
    const inv = parseUrlInvite();
    if (inv?.relays.length) {
      return Array.from(new Set([...base, ...inv.relays]));
    }
    return base;
  });
  const [relayInput, setRelayInput] = useState('');
  const [relayStatuses, setRelayStatuses] = useState<Record<string, RelayStatus>>({});
  const [events, setEvents] = useState<Map<string, NostrEvent>>(new Map());
  const [notice, setNotice] = useState<string>(
    '0% platform commission — every action is cryptographically signed on your device over open Nostr relays.',
  );
  const [qrSvg, setQrSvg] = useState<string>('');

  const poolRef = useRef<RelayPool | null>(null);

  // Request form state
  const [reqCategory, setReqCategory] = useState<ServiceCategory>('ride');
  const [reqTitle, setReqTitle] = useState('Palermo Soho → Aeroparque');
  const [reqDesc, setReqDesc] = useState('1 pasajero + 1 carry-on. Salida ahora.');
  const [reqOrigin, setReqOrigin] = useState('Palermo Soho');
  const [reqDest, setReqDest] = useState('Aeroparque (AEP)');
  const [reqLat, setReqLat] = useState('-34.5889');
  const [reqLng, setReqLng] = useState('-58.4305');
  const [reqExactPickup, setReqExactPickup] = useState('Honduras 4850, puerta verde');
  const [reqExactDropoff, setReqExactDropoff] = useState('Aeroparque Terminal A');
  const [reqAmount, setReqAmount] = useState('8500');
  const [reqCurrency, setReqCurrency] = useState('ARS');
  const [reqPayments, setReqPayments] = useState<PaymentMethod[]>(['cash', 'bank_transfer', 'lightning']);

  // Provider profile & offer form state
  const [provName, setProvName] = useState('Sofía (Directo Driver)');
  const [provBio, setProvBio] = useState('Viajes directos en CABA sin intermediarios.');
  const [provVehicle, setProvVehicle] = useState('VW Polo Blanco');
  const [provPayments, setProvPayments] = useState<PaymentMethod[]>(['cash', 'bank_transfer', 'lightning']);
  const [offerAmounts, setOfferAmounts] = useState<Record<string, string>>({});
  const [offerEtas, setOfferEtas] = useState<Record<string, string>>({});
  const [offerNotes, setOfferNotes] = useState<Record<string, string>>({});

  // Chat & receipt state
  const [chatText, setChatText] = useState('');
  const [receiptRating, setReceiptRating] = useState(5);
  const [receiptReview, setReceiptReview] = useState('Excelente coordinación directa, 0% intermediarios.');

  // WoT & Passport state
  const [vouchInput, setVouchInput] = useState('');
  const [vouchRelation, setVouchRelation] = useState<VouchRelation>('direct_client');
  const [vouchWeight, setVouchWeight] = useState('0.9');
  const [vouchNote, setVouchNote] = useState('Persona de confianza en mi círculo local.');
  const [passportInput, setPassportInput] = useState('');
  const [passportVerifyResult, setPassportVerifyResult] = useState<string>('');
  const [nsecImport, setNsecImport] = useState('');

  const shareableWebInviteUrl = useMemo(() => {
    const origin =
      typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : 'https://directo.local/';
    const params = new URLSearchParams();
    params.set('peer', keyPair.npub);
    if (provName.trim()) params.set('label', provName.trim());
    for (const r of relays.slice(0, 2)) {
      params.append('relay', r);
    }
    return `${origin}?${params.toString()}`;
  }, [keyPair.npub, provName, relays]);

  // Generate scannable QR code SVG locally (zero external API!)
  useEffect(() => {
    QRCode.toString(shareableWebInviteUrl, {
      type: 'svg',
      margin: 1,
      width: 176,
      color: { dark: '#e8eef6', light: '#0b0f14' },
    })
      .then(setQrSvg)
      .catch(() => setQrSvg(''));
  }, [shareableWebInviteUrl]);

  // Connect RelayPool
  useEffect(() => {
    const pool = new RelayPool(relays);
    poolRef.current = pool;
    const unsubStatus = pool.onStatusChange((st) => setRelayStatuses(st));
    const unsubEvents = pool.subscribe(
      [{ '#t': [DOCP_PROTOCOL_TAG], limit: 250 }],
      (ev) => {
        setEvents((prev) => {
          if (prev.has(ev.id)) return prev;
          const next = new Map(prev);
          next.set(ev.id, ev);
          return next;
        });
      },
    );
    return () => {
      unsubStatus();
      unsubEvents();
      pool.close();
      poolRef.current = null;
    };
  }, [relays]);

  const allEvents = useMemo(() => Array.from(events.values()).sort((a, b) => b.created_at - a.created_at), [events]);

  const profiles = useMemo(() => {
    const map = new Map<string, ProviderProfile>();
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.PROVIDER_PROFILE) continue;
      const p = parseProviderProfile(ev);
      if (p && !map.has(p.pubkey)) map.set(p.pubkey, p);
    }
    return map;
  }, [allEvents]);

  const intents = useMemo(() => {
    const map = new Map<string, CoordinationIntent>();
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.INTENT) continue;
      const parsed = parseIntent(ev);
      if (!parsed) continue;
      const key = `${parsed.requesterPubkey}:${parsed.intentId}`;
      if (!map.has(key)) map.set(key, parsed);
    }
    return Array.from(map.values()).sort((a, b) => b.createdAt - a.createdAt);
  }, [allEvents]);

  const offers = useMemo(() => {
    const list: ProviderOffer[] = [];
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.OFFER) continue;
      const o = parseOffer(ev);
      if (o) list.push(o);
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }, [allEvents]);

  const decryptedAcceptances = useMemo(() => {
    const map = new Map<string, AcceptanceDisclosure>();
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.ACCEPTANCE) continue;
      const dec = decryptAcceptance(ev, keyPair.privateKeyHex, keyPair.publicKeyHex);
      if (dec && !map.has(dec.intentId)) {
        map.set(dec.intentId, dec);
      }
    }
    return map;
  }, [allEvents, keyPair]);

  const decryptedMessages = useMemo(() => {
    const list: CoordinationMessage[] = [];
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.COORDINATION_MSG) continue;
      const msg = decryptCoordinationMessage(ev, keyPair.privateKeyHex, keyPair.publicKeyHex);
      if (msg) list.push(msg);
    }
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }, [allEvents, keyPair]);

  const wot = useMemo(() => computeWebOfTrust(keyPair.publicKeyHex, allEvents), [keyPair.publicKeyHex, allEvents]);

  const computedGeohash = useMemo(() => {
    const lat = Number(reqLat);
    const lng = Number(reqLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '69y7p';
    try {
      return encodeGeohash(lat, lng, 5);
    } catch {
      return '69y7p';
    }
  }, [reqLat, reqLng]);

  async function publishEvent(ev: NostrEvent, okMsg: string) {
    setEvents((prev) => {
      const next = new Map(prev);
      next.set(ev.id, ev);
      return next;
    });
    const pool = poolRef.current;
    if (!pool) return;
    const res = await pool.publish(ev);
    const okCount = Object.values(res).filter(Boolean).length;
    setNotice(`${okMsg} (signed & acknowledged by ${okCount}/${Object.keys(res).length} relay(s))`);
  }

  function togglePayment(list: PaymentMethod[], setter: (v: PaymentMethod[]) => void, pm: PaymentMethod) {
    setter(list.includes(pm) ? list.filter((x) => x !== pm) : [...list, pm]);
  }

  function handleUseGps() {
    if (!navigator.geolocation) {
      setNotice('Geolocation unavailable in this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setReqLat(pos.coords.latitude.toFixed(4));
        setReqLng(pos.coords.longitude.toFixed(4));
        setNotice('Coordinates updated locally — only the coarse 5-char geohash is ever broadcast publicly.');
      },
      (err) => setNotice(`GPS permission declined or unavailable: ${err.message}`),
    );
  }

  async function handlePublishIntent(e: React.FormEvent) {
    e.preventDefault();
    const ev = createIntentEvent(
      {
        category: reqCategory,
        geohash: computedGeohash,
        title: reqTitle,
        description: reqDesc,
        coarseOrigin: reqOrigin,
        coarseDestination: reqDest || undefined,
        suggestedAmount: Number(reqAmount) || undefined,
        currency: reqCurrency,
        paymentMethods: reqPayments.length ? reqPayments : ['cash'],
        expiresInSeconds: 3600,
      },
      keyPair.privateKeyHex,
    );
    await publishEvent(ev, `Published intent "${reqTitle}" in coarse geohash ${computedGeohash}`);
  }

  async function handlePublishProfile(e: React.FormEvent) {
    e.preventDefault();
    const ev = createProviderProfileEvent(
      {
        name: provName,
        bio: provBio,
        vehicle: provVehicle,
        categories: ['ride', 'delivery'],
        paymentMethods: provPayments.length ? provPayments : ['cash'],
        geohash: computedGeohash,
        status: 'online',
        baseCurrency: reqCurrency,
      },
      keyPair.privateKeyHex,
    );
    await publishEvent(ev, `Broadcast provider profile "${provName}"`);
  }

  async function handleSubmitOffer(intent: CoordinationIntent) {
    const amount = Number(offerAmounts[intent.intentId] ?? intent.suggestedAmount ?? 8000);
    const etaMinutes = Number(offerEtas[intent.intentId] ?? 5);
    const note = offerNotes[intent.intentId] ?? 'Listo para salir ahora, sin intermediarios.';
    const ev = createOfferEvent(
      {
        intentId: intent.intentId,
        intentEventId: intent.eventId,
        requesterPubkey: intent.requesterPubkey,
        amount,
        currency: intent.currency,
        etaMinutes,
        paymentMethods: provPayments.length ? provPayments : ['cash'],
        note,
      },
      keyPair.privateKeyHex,
    );
    await publishEvent(ev, `Sent signed offer (${amount} ${intent.currency}, ETA ${etaMinutes}m)`);
  }

  async function handleAcceptOffer(intent: CoordinationIntent, offer: ProviderOffer) {
    const pin = generatePickupPin();
    const ev = createAcceptanceEvent(
      {
        intentId: intent.intentId,
        offerEventId: offer.offerEventId,
        providerPubkey: offer.providerPubkey,
        exactPickup: { address: reqExactPickup, lat: Number(reqLat), lng: Number(reqLng) },
        exactDropoff: reqExactDropoff ? { address: reqExactDropoff } : undefined,
        pickupPin: pin,
        chosenPaymentMethod: offer.paymentMethods[0] ?? 'cash',
        note: 'Exact address encrypted via NIP-44 v2 strictly to your pubkey.',
      },
      keyPair.privateKeyHex,
      keyPair.publicKeyHex,
    );
    await publishEvent(ev, `Accepted offer & NIP-44 encrypted pickup (PIN ${pin})`);
  }

  async function handleSendChat(intentId: string, recipientPubkey: string, status?: 'en_route' | 'arrived' | 'completed') {
    const text = status ? `Status update: ${status}` : chatText.trim();
    if (!text) return;
    const ev = createCoordinationMessageEvent(
      {
        intentId,
        kind: status ? 'status' : 'chat',
        status,
        message: text,
      },
      recipientPubkey,
      keyPair.privateKeyHex,
    );
    setChatText('');
    await publishEvent(ev, 'Sent NIP-44 encrypted message');
  }

  async function handleSignReceipt(intent: CoordinationIntent, offer: ProviderOffer, role: 'requester' | 'provider') {
    const counterpartyPubkey = role === 'requester' ? offer.providerPubkey : intent.requesterPubkey;
    const ev = createReceiptEvent(
      {
        intentId: intent.intentId,
        offerEventId: offer.offerEventId,
        counterpartyPubkey,
        role,
        category: intent.category,
        amountSettled: offer.amount,
        currency: offer.currency,
        paymentMethod: offer.paymentMethods[0] ?? 'cash',
        rating: receiptRating,
        tags: ['punctual', 'fair_price', 'direct'],
        review: receiptReview,
      },
      keyPair.privateKeyHex,
      keyPair.publicKeyHex,
    );
    await publishEvent(ev, `Signed portable completion receipt (${role}, ${receiptRating}★)`);
  }

  async function handleVouch(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseDirectoInviteUri(vouchInput);
    const targetHex = parsed?.pubkeyHex ?? (/^[0-9a-f]{64}$/i.test(vouchInput.trim()) ? vouchInput.trim().toLowerCase() : null);
    if (!targetHex) {
      setNotice('Invalid npub, hex pubkey, or directo:// invite URI');
      return;
    }
    const ev = createVouchEvent(
      {
        targetPubkey: targetHex,
        relation: vouchRelation,
        weight: Number(vouchWeight) || 0.9,
        note: vouchNote,
      },
      keyPair.privateKeyHex,
    );
    setVouchInput('');
    await publishEvent(ev, `Published Circle Vouch for ${shortKey(targetHex)}`);
  }

  async function handleVouchIncomingInvite() {
    if (!incomingInvite) return;
    const ev = createVouchEvent(
      {
        targetPubkey: incomingInvite.pubkeyHex,
        relation: 'direct_client',
        weight: 0.95,
        note: `Added via direct QR/link invite${incomingInvite.label ? ` (${incomingInvite.label})` : ''}`,
      },
      keyPair.privateKeyHex,
    );
    await publishEvent(ev, `Added ${incomingInvite.label ?? shortKey(incomingInvite.pubkeyHex)} to your Trusted Circle`);
    setIncomingInvite(null);
  }

  async function handleSeedNeighborhoodDemo() {
    const friend = generateKeyPair();
    const honestDriver = generateKeyPair();
    const sybilScammer = generateKeyPair();
    const sybilSocks = Array.from({ length: 4 }, () => generateKeyPair());

    const batch: NostrEvent[] = [];

    batch.push(
      createVouchEvent(
        { targetPubkey: friend.publicKeyHex, relation: 'friend', weight: 1.0, note: 'Vecina del barrio' },
        primaryKey.privateKeyHex,
      ),
      createVouchEvent(
        { targetPubkey: honestDriver.publicKeyHex, relation: 'direct_client', weight: 0.95, note: 'Conductor directo de confianza' },
        friend.privateKeyHex,
      ),
      createProviderProfileEvent(
        {
          name: 'Martín (Corolla Gris · WoT Verificado)',
          bio: 'Viajes directos Palermo / Aeroparque / Ezeiza. Sin comisión de apps.',
          vehicle: 'Toyota Corolla 2022',
          categories: ['ride', 'delivery'],
          paymentMethods: ['cash', 'bank_transfer', 'lightning'],
          geohash: computedGeohash,
          status: 'online',
          baseCurrency: 'ARS',
        },
        honestDriver.privateKeyHex,
      ),
      createProviderProfileEvent(
        {
          name: 'SuperCheapBot99 (Sybil Ring)',
          bio: '100% 5-star reviews!! (all self-farmed outside your WoT)',
          categories: ['ride'],
          paymentMethods: ['cash'],
          geohash: computedGeohash,
          status: 'online',
          baseCurrency: 'ARS',
        },
        sybilScammer.privateKeyHex,
      ),
    );

    batch.push(
      createReceiptEvent(
        {
          intentId: 'past-ride-001',
          offerEventId: 'past-offer-001',
          counterpartyPubkey: honestDriver.publicKeyHex,
          role: 'requester',
          category: 'ride',
          amountSettled: 7800,
          currency: 'ARS',
          paymentMethod: 'bank_transfer',
          rating: 5,
          tags: ['punctual', 'safe', 'fair_price'],
          review: 'Súper puntual y 25% más barato que Uber.',
        },
        friend.privateKeyHex,
        friend.publicKeyHex,
      ),
      createReceiptEvent(
        {
          intentId: 'past-ride-001',
          offerEventId: 'past-offer-001',
          counterpartyPubkey: friend.publicKeyHex,
          role: 'provider',
          category: 'ride',
          amountSettled: 7800,
          currency: 'ARS',
          paymentMethod: 'bank_transfer',
          rating: 5,
          tags: ['punctual'],
        },
        honestDriver.privateKeyHex,
        honestDriver.publicKeyHex,
      ),
    );

    for (let i = 0; i < sybilSocks.length; i++) {
      const sock = sybilSocks[i];
      batch.push(
        createReceiptEvent(
          {
            intentId: `sybil-ride-${i}`,
            offerEventId: `sybil-offer-${i}`,
            counterpartyPubkey: sybilScammer.publicKeyHex,
            role: 'requester',
            category: 'ride',
            amountSettled: 3000,
            currency: 'ARS',
            paymentMethod: 'cash',
            rating: 5,
            review: 'Definitely not a fake sockpuppet!',
          },
          sock.privateKeyHex,
          sock.publicKeyHex,
        ),
        createReceiptEvent(
          {
            intentId: `sybil-ride-${i}`,
            offerEventId: `sybil-offer-${i}`,
            counterpartyPubkey: sock.publicKeyHex,
            role: 'provider',
            category: 'ride',
            amountSettled: 3000,
            currency: 'ARS',
            paymentMethod: 'cash',
            rating: 5,
          },
          sybilScammer.privateKeyHex,
          sybilScammer.publicKeyHex,
        ),
      );
    }

    const demoIntentEv = createIntentEvent(
      {
        category: 'ride',
        geohash: computedGeohash,
        title: 'Palermo Soho → Aeroparque',
        description: 'Demo en vivo: compará la oferta verificada en tu Web of Trust vs el anillo Sybil.',
        coarseOrigin: 'Palermo Soho',
        coarseDestination: 'Aeroparque (AEP)',
        suggestedAmount: 8500,
        currency: 'ARS',
        paymentMethods: ['cash', 'bank_transfer', 'lightning'],
        expiresInSeconds: 3600,
      },
      primaryKey.privateKeyHex,
    );
    const parsedDemoIntent = parseIntent(demoIntentEv)!;
    batch.push(
      demoIntentEv,
      createOfferEvent(
        {
          intentId: parsedDemoIntent.intentId,
          intentEventId: parsedDemoIntent.eventId,
          requesterPubkey: primaryKey.publicKeyHex,
          amount: 8000,
          currency: 'ARS',
          etaMinutes: 4,
          paymentMethods: ['cash', 'bank_transfer', 'lightning'],
          note: 'Estoy a 4 cuadras. Soy el conductor que recomendó tu amiga.',
        },
        honestDriver.privateKeyHex,
      ),
      createOfferEvent(
        {
          intentId: parsedDemoIntent.intentId,
          intentEventId: parsedDemoIntent.eventId,
          requesterPubkey: primaryKey.publicKeyHex,
          amount: 4500,
          currency: 'ARS',
          etaMinutes: 1,
          paymentMethods: ['cash'],
          note: 'Oferta sospechosamente barata con 4 reseñas Sybil falsas.',
        },
        sybilScammer.privateKeyHex,
      ),
    );

    for (const ev of batch) {
      await publishEvent(ev, 'Seeded live neighborhood scenario');
    }
    setNotice(
      `Seeded ${batch.length} signed Nostr events: Honest 2-hop WoT Driver vs 4-sockpuppet Sybil ring. Inspect offers below!`,
    );
  }

  function handleExportPassport() {
    const passport = exportReputationPassport(keyPair.publicKeyHex, allEvents);
    const json = JSON.stringify(passport, null, 2);
    setPassportInput(json);
    navigator.clipboard?.writeText(json).catch(() => {});
    setNotice(`Exported Portable Reputation Passport (${passport.events.length} signed events) into box & clipboard.`);
  }

  function handleVerifyPassport() {
    try {
      const parsed = JSON.parse(passportInput) as ReputationPassport;
      const res = verifyReputationPassport(parsed);
      setPassportVerifyResult(JSON.stringify(res, null, 2));
    } catch (err) {
      setPassportVerifyResult(`Invalid JSON passport: ${String(err)}`);
    }
  }

  function handleImportNsec() {
    try {
      const kp = keyPairFromNsec(nsecImport.trim());
      localStorage.setItem(STORAGE_KEY_PRIMARY, kp.privateKeyHex);
      setPrimaryKey(kp);
      setActivePersona('primary');
      setNsecImport('');
      setNotice(`Imported sovereign identity ${shortKey(kp.publicKeyHex)}`);
    } catch (err) {
      setNotice(`Failed to import nsec: ${String(err)}`);
    }
  }

  const connectedCount = Object.values(relayStatuses).filter((s) => s === 'connected').length;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>
            ⚡ DIRECTO <span className="pill accent">DOCP-1 · Nostr</span>
          </h1>
          <p>{t.subtitle}</p>
        </div>

        <div className="pill-row">
          <span className={`pill ${connectedCount > 0 ? 'green' : 'amber'}`}>
            ● {connectedCount}/{relays.length} Relay{relays.length === 1 ? '' : 's'}
          </span>
          <span className="pill purple mono" title={keyPair.npub}>
            Key: {shortKey(keyPair.publicKeyHex)}
          </span>
          <button
            className="btn secondary"
            onClick={() => setLang(lang === 'es' ? 'en' : 'es')}
            title="Switch language"
          >
            {lang.toUpperCase()}
          </button>
          <button
            className="btn secondary"
            onClick={() => setActivePersona(activePersona === 'primary' ? 'secondary' : 'primary')}
            title="Switch between two local cryptographic personas to test live peer-to-peer coordination"
          >
            Persona: {activePersona === 'primary' ? 'Rider (A)' : 'Provider (B)'}
          </button>
          <button className="btn green" onClick={handleSeedNeighborhoodDemo}>
            {t.seedDemo}
          </button>
        </div>
      </header>

      {incomingInvite && (
        <div className="banner row-between">
          <div>
            <strong>🤝 Direct Peer Invite Detected:</strong>{' '}
            {incomingInvite.label ? `${incomingInvite.label} ` : ''}
            <code className="mono">{shortKey(incomingInvite.pubkeyHex)}</code>
          </div>
          <div className="pill-row">
            <button className="btn green" onClick={handleVouchIncomingInvite}>
              {t.vouchInvited}
            </button>
            <button className="btn secondary" onClick={() => setIncomingInvite(null)}>
              {t.dismiss}
            </button>
          </div>
        </div>
      )}

      {notice && <div className="banner">{notice}</div>}

      <nav className="tabs">
        <button className={`tab-btn ${tab === 'request' ? 'active' : ''}`} onClick={() => setTab('request')}>
          {t.tabRequest} ({intents.length})
        </button>
        <button className={`tab-btn ${tab === 'provide' ? 'active' : ''}`} onClick={() => setTab('provide')}>
          {t.tabProvide} ({profiles.size} online)
        </button>
        <button className={`tab-btn ${tab === 'wot' ? 'active' : ''}`} onClick={() => setTab('wot')}>
          {t.tabWot} ({wot.bilateralReceipts.length} bilateral)
        </button>
        <button className={`tab-btn ${tab === 'wire' ? 'active' : ''}`} onClick={() => setTab('wire')}>
          {t.tabWire} ({allEvents.length})
        </button>
      </nav>

      {tab === 'request' && (
        <div className="grid-2">
          <section className="card">
            <div className="row-between" style={{ marginBottom: 8 }}>
              <h2 style={{ margin: 0 }}>{t.broadcastIntent}</h2>
              <button type="button" className="btn secondary" onClick={handleUseGps}>
                📍 {t.useGps}
              </button>
            </div>
            <p className="muted">
              Only the coarse geohash (<code className="mono">{computedGeohash}</code>, ~4.9km) is broadcast publicly. Your
              exact pickup address is <strong>NIP-44 v2 encrypted</strong> strictly to the provider you accept.
            </p>
            <form className="form-grid" onSubmit={handlePublishIntent}>
              <div className="form-row">
                <label>
                  Category
                  <select value={reqCategory} onChange={(e) => setReqCategory(e.target.value as ServiceCategory)}>
                    {ALL_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Suggested Price &amp; Currency
                  <div className="form-row">
                    <input value={reqAmount} onChange={(e) => setReqAmount(e.target.value)} />
                    <input value={reqCurrency} onChange={(e) => setReqCurrency(e.target.value)} />
                  </div>
                </label>
              </div>
              <label>
                Public Title
                <input value={reqTitle} onChange={(e) => setReqTitle(e.target.value)} required />
              </label>
              <label>
                Public Notes
                <input value={reqDesc} onChange={(e) => setReqDesc(e.target.value)} />
              </label>
              <div className="form-row">
                <label>
                  Coarse Zone Origin (Public)
                  <input value={reqOrigin} onChange={(e) => setReqOrigin(e.target.value)} />
                </label>
                <label>
                  Coarse Destination (Public)
                  <input value={reqDest} onChange={(e) => setReqDest(e.target.value)} />
                </label>
              </div>
              <div className="form-row">
                <label>
                  Latitude (coarse geohash)
                  <input value={reqLat} onChange={(e) => setReqLat(e.target.value)} />
                </label>
                <label>
                  Longitude (coarse geohash)
                  <input value={reqLng} onChange={(e) => setReqLng(e.target.value)} />
                </label>
              </div>
              <div className="form-row">
                <label>
                  🔒 Exact Pickup (Encrypted ONLY on accept)
                  <input value={reqExactPickup} onChange={(e) => setReqExactPickup(e.target.value)} />
                </label>
                <label>
                  🔒 Exact Dropoff (Encrypted ONLY on accept)
                  <input value={reqExactDropoff} onChange={(e) => setReqExactDropoff(e.target.value)} />
                </label>
              </div>
              <div>
                <div className="muted" style={{ marginBottom: 6 }}>
                  Accepted Payment Rails (Payment-Agnostic)
                </div>
                <div className="checkbox-row">
                  {ALL_PAYMENTS.map((pm) => (
                    <button
                      type="button"
                      key={pm}
                      className={`chip-toggle ${reqPayments.includes(pm) ? 'on' : ''}`}
                      onClick={() => togglePayment(reqPayments, setReqPayments, pm)}
                    >
                      {pm}
                    </button>
                  ))}
                </div>
              </div>
              <button type="submit" className="btn">
                {t.broadcastBtn}
              </button>
            </form>
          </section>

          <section className="card">
            <h2>{t.activeIntents}</h2>
            <div className="item-list">
              {intents.length === 0 && (
                <p className="muted">
                  No intents yet. Publish one on the left or click <strong>{t.seedDemo}</strong> above!
                </p>
              )}
              {intents.map((intent) => {
                const intentOffers = offers.filter((o) => o.intentId === intent.intentId);
                const accepted = decryptedAcceptances.get(intent.intentId);
                const acceptedOffer = intentOffers.find((o) => o.offerEventId === accepted?.offerEventId);
                const intentMsgs = decryptedMessages.filter((m) => m.intentId === intent.intentId);

                return (
                  <div key={intent.eventId} className="item-box">
                    <div className="row-between">
                      <strong>{intent.title}</strong>
                      <span className="pill accent">
                        {intent.category} · geo:{intent.geohash}
                      </span>
                    </div>
                    <p className="muted" style={{ margin: '4px 0 8px' }}>
                      {intent.description} · Suggested: {intent.suggestedAmount ?? '—'} {intent.currency} · By{' '}
                      <span className="mono">{shortKey(intent.requesterPubkey)}</span>
                    </p>

                    {accepted && (
                      <div className="encrypted-box">
                        <div className="row-between">
                          <strong>🔓 NIP-44 Decrypted Match</strong>
                          <span className="pill green">PIN: {accepted.pickupPin}</span>
                        </div>
                        <div>
                          Pickup: <strong>{accepted.exactPickup.address}</strong>
                          {accepted.exactDropoff ? ` → ${accepted.exactDropoff.address}` : ''}
                        </div>
                        <div className="muted">
                          Payment: {accepted.chosenPaymentMethod} · Provider: {shortKey(accepted.providerPubkey)}
                        </div>
                        {intentMsgs.length > 0 && (
                          <div style={{ marginTop: 8 }}>
                            {intentMsgs.map((m) => (
                              <div key={m.eventId} className="muted">
                                [{shortKey(m.senderPubkey)}]: {m.message}
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="row-between" style={{ marginTop: 8 }}>
                          <input
                            placeholder="Send NIP-44 encrypted chat..."
                            value={chatText}
                            onChange={(e) => setChatText(e.target.value)}
                            style={{ flex: 1 }}
                          />
                          <button
                            className="btn secondary"
                            onClick={() =>
                              handleSendChat(
                                intent.intentId,
                                keyPair.publicKeyHex === accepted.requesterPubkey
                                  ? accepted.providerPubkey
                                  : accepted.requesterPubkey,
                              )
                            }
                          >
                            Send
                          </button>
                        </div>
                        {acceptedOffer && (
                          <div className="row-between" style={{ marginTop: 10 }}>
                            <select
                              value={receiptRating}
                              onChange={(e) => setReceiptRating(Number(e.target.value))}
                              style={{ width: 90 }}
                            >
                              {[5, 4, 3, 2, 1].map((r) => (
                                <option key={r} value={r}>
                                  {r} ★
                                </option>
                              ))}
                            </select>
                            <input
                              value={receiptReview}
                              onChange={(e) => setReceiptReview(e.target.value)}
                              style={{ flex: 1 }}
                            />
                            <button
                              className="btn green"
                              onClick={() =>
                                handleSignReceipt(
                                  intent,
                                  acceptedOffer,
                                  keyPair.publicKeyHex === intent.requesterPubkey ? 'requester' : 'provider',
                                )
                              }
                            >
                              Co-Sign Receipt
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div style={{ marginTop: 10, display: 'grid', gap: 8 }}>
                      {intentOffers.length === 0 && <div className="muted">Waiting for provider offers...</div>}
                      {intentOffers.map((offer) => {
                        const rep = wot.reputations.get(offer.providerPubkey);
                        const profile = profiles.get(offer.providerPubkey);
                        const isSybil = rep?.sybilWarning;
                        const isTrusted = (rep?.wotTrustWeight ?? 0) > 0;

                        return (
                          <div
                            key={offer.offerEventId}
                            className={`item-box ${isSybil ? 'warn' : isTrusted ? 'highlight' : ''}`}
                          >
                            <div className="row-between">
                              <strong>
                                {profile?.name ?? shortKey(offer.providerPubkey)} — {offer.amount} {offer.currency}
                              </strong>
                              <span className="pill">ETA {offer.etaMinutes}m</span>
                            </div>
                            <div className="pill-row" style={{ margin: '6px 0' }}>
                              {rep?.trustHops !== null && rep?.trustHops !== undefined ? (
                                <span className="pill green">
                                  ✓ WoT Hop {rep.trustHops} (trust {rep.wotTrustWeight})
                                </span>
                              ) : (
                                <span className="pill amber">Outside your WoT</span>
                              )}
                              {rep?.wotScore ? (
                                <span className="pill green">
                                  ★ {rep.wotScore}/5 ({rep.wotVerifiedReceiptCount} trusted)
                                </span>
                              ) : (
                                <span className="pill">No trusted receipts</span>
                              )}
                              {isSybil && (
                                <span className="pill red">
                                  ⚠ SYBIL WARNING ({rep.outsideWotReceiptCount} unverified outside-WoT receipts)
                                </span>
                              )}
                            </div>
                            {offer.note && <div className="muted">{offer.note}</div>}
                            {intent.requesterPubkey === keyPair.publicKeyHex && !accepted && (
                              <div style={{ marginTop: 8 }}>
                                <button className="btn" onClick={() => handleAcceptOffer(intent, offer)}>
                                  {t.acceptBtn}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {tab === 'provide' && (
        <div className="grid-2">
          <section className="card">
            <h2>Your Sovereign Provider Profile (0% Cut)</h2>
            <p className="muted">
              Switch to <strong>Persona: Provider (B)</strong> in the top bar (or open a second device/tab) to quote live
              over real Nostr WebSocket relays!
            </p>
            <form className="form-grid" onSubmit={handlePublishProfile}>
              <label>
                Display Name
                <input value={provName} onChange={(e) => setProvName(e.target.value)} required />
              </label>
              <label>
                Vehicle / Specialty
                <input value={provVehicle} onChange={(e) => setProvVehicle(e.target.value)} />
              </label>
              <label>
                Bio
                <textarea value={provBio} onChange={(e) => setProvBio(e.target.value)} />
              </label>
              <div className="checkbox-row">
                {ALL_PAYMENTS.map((pm) => (
                  <button
                    type="button"
                    key={pm}
                    className={`chip-toggle ${provPayments.includes(pm) ? 'on' : ''}`}
                    onClick={() => togglePayment(provPayments, setProvPayments, pm)}
                  >
                    {pm}
                  </button>
                ))}
              </div>
              <button type="submit" className="btn">
                Broadcast Online Availability (Kind 38400)
              </button>
            </form>
          </section>

          <section className="card">
            <h2>Open Local Requests — Quote Directly</h2>
            <div className="item-list">
              {intents.map((intent) => {
                const accepted = decryptedAcceptances.get(intent.intentId);
                return (
                  <div key={intent.eventId} className="item-box">
                    <div className="row-between">
                      <strong>{intent.title}</strong>
                      <span className="pill accent">geo:{intent.geohash}</span>
                    </div>
                    <div className="muted" style={{ margin: '4px 0 8px' }}>
                      {intent.coarseOrigin} {intent.coarseDestination ? `→ ${intent.coarseDestination}` : ''} · Suggested{' '}
                      {intent.suggestedAmount ?? '—'} {intent.currency}
                    </div>
                    {accepted && accepted.providerPubkey === keyPair.publicKeyHex ? (
                      <div className="encrypted-box">
                        <strong>🔓 Accepted! Decrypted Exact Pickup:</strong> {accepted.exactPickup.address} (PIN{' '}
                        <strong>{accepted.pickupPin}</strong>)
                        <div className="pill-row" style={{ marginTop: 8 }}>
                          <button
                            className="btn secondary"
                            onClick={() => handleSendChat(intent.intentId, accepted.requesterPubkey, 'en_route')}
                          >
                            En Route
                          </button>
                          <button
                            className="btn secondary"
                            onClick={() => handleSendChat(intent.intentId, accepted.requesterPubkey, 'arrived')}
                          >
                            Arrived
                          </button>
                          <button
                            className="btn green"
                            onClick={() => handleSendChat(intent.intentId, accepted.requesterPubkey, 'completed')}
                          >
                            Mark Completed
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="form-grid">
                        <div className="form-row">
                          <input
                            placeholder={`Price (${intent.currency})`}
                            value={offerAmounts[intent.intentId] ?? String(intent.suggestedAmount ?? 8000)}
                            onChange={(e) => setOfferAmounts({ ...offerAmounts, [intent.intentId]: e.target.value })}
                          />
                          <input
                            placeholder="ETA minutes"
                            value={offerEtas[intent.intentId] ?? '5'}
                            onChange={(e) => setOfferEtas({ ...offerEtas, [intent.intentId]: e.target.value })}
                          />
                        </div>
                        <input
                          placeholder="Direct note to requester..."
                          value={offerNotes[intent.intentId] ?? ''}
                          onChange={(e) => setOfferNotes({ ...offerNotes, [intent.intentId]: e.target.value })}
                        />
                        <button className="btn" onClick={() => handleSubmitOffer(intent)}>
                          Send Direct Offer (Kind 38402)
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {tab === 'wot' && (
        <div className="grid-2">
          <section className="card">
            <h2>Your Sovereign Identity &amp; Scannable QR Invite</h2>
            <div className="item-box" style={{ marginBottom: 12 }}>
              <div className="row-between" style={{ alignItems: 'flex-start' }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div className="muted" style={{ marginBottom: 6 }}>
                    Show this QR code to a rider/client to break free from platforms on Day 1:
                  </div>
                  <div className="pill-row" style={{ marginBottom: 8 }}>
                    <button
                      className="btn"
                      onClick={() => {
                        navigator.clipboard?.writeText(shareableWebInviteUrl).catch(() => {});
                        setNotice('Copied shareable invite link to clipboard!');
                      }}
                    >
                      {t.copyInvite}
                    </button>
                  </div>
                  <div className="muted" style={{ fontSize: '0.72rem', wordBreak: 'break-all' }}>
                    <code className="mono">{buildDirectoInviteUri(keyPair.publicKeyHex, relays)}</code>
                  </div>
                </div>
                {qrSvg && (
                  <div
                    style={{
                      width: 150,
                      height: 150,
                      borderRadius: 10,
                      overflow: 'hidden',
                      border: '1px solid var(--border)',
                    }}
                    dangerouslySetInnerHTML={{ __html: qrSvg }}
                  />
                )}
              </div>
            </div>

            <form className="form-grid" onSubmit={handleVouch}>
              <h3>Vouch for a Trusted Peer (Kind 38406)</h3>
              <label>
                Peer npub, hex pubkey, or directo:// URI
                <input
                  value={vouchInput}
                  onChange={(e) => setVouchInput(e.target.value)}
                  placeholder="npub1... or directo://peer/..."
                  required
                />
              </label>
              <div className="form-row">
                <label>
                  Relationship
                  <select value={vouchRelation} onChange={(e) => setVouchRelation(e.target.value as VouchRelation)}>
                    <option value="direct_client">direct_client</option>
                    <option value="fellow_provider">fellow_provider</option>
                    <option value="neighbor">neighbor</option>
                    <option value="coop_member">coop_member</option>
                    <option value="friend">friend</option>
                  </select>
                </label>
                <label>
                  Trust Weight (0.1–1.0)
                  <input value={vouchWeight} onChange={(e) => setVouchWeight(e.target.value)} />
                </label>
              </div>
              <label>
                Note
                <input value={vouchNote} onChange={(e) => setVouchNote(e.target.value)} />
              </label>
              <button type="submit" className="btn">
                Sign &amp; Publish Vouch
              </button>
            </form>

            <hr style={{ borderColor: 'var(--border)', margin: '16px 0' }} />

            <h3>Relays &amp; Key Portability</h3>
            <div className="form-grid">
              <div className="pill-row">
                {relays.map((r) => (
                  <span key={r} className={`pill ${relayStatuses[r] === 'connected' ? 'green' : 'amber'}`}>
                    {r}{' '}
                    {relays.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setRelays(relays.filter((x) => x !== r))}
                        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>
              <div className="row-between">
                <input
                  placeholder="Add relay (e.g. wss://nos.lol)"
                  value={relayInput}
                  onChange={(e) => setRelayInput(e.target.value)}
                  style={{ flex: 1 }}
                />
                <button
                  className="btn secondary"
                  onClick={() => {
                    if (relayInput.trim() && !relays.includes(relayInput.trim())) {
                      setRelays([...relays, relayInput.trim()]);
                      setRelayInput('');
                    }
                  }}
                >
                  Add
                </button>
                <button
                  className="btn secondary"
                  onClick={() => setRelays(Array.from(new Set([...relays, ...PUBLIC_RELAYS])))}
                >
                  {t.addPublicRelays}
                </button>
              </div>
              <div className="row-between">
                <input
                  placeholder="Import existing nsec1..."
                  value={nsecImport}
                  onChange={(e) => setNsecImport(e.target.value)}
                  style={{ flex: 1 }}
                />
                <button className="btn secondary" onClick={handleImportNsec}>
                  Import nsec
                </button>
              </div>
            </div>
          </section>

          <section className="card">
            <h2>Web-of-Trust Graph &amp; Portable Reputation Passport</h2>
            <div className="item-list" style={{ marginBottom: 14 }}>
              {Array.from(wot.reputations.values())
                .filter((r) => r.pubkey !== keyPair.publicKeyHex)
                .map((r) => (
                  <div
                    key={r.pubkey}
                    className={`item-box ${r.sybilWarning ? 'warn' : r.wotTrustWeight > 0 ? 'highlight' : ''}`}
                  >
                    <div className="row-between">
                      <strong>{profiles.get(r.pubkey)?.name ?? shortKey(r.pubkey)}</strong>
                      <span className="mono muted">{shortKey(r.pubkey)}</span>
                    </div>
                    <div className="pill-row" style={{ marginTop: 6 }}>
                      <span className={`pill ${r.wotTrustWeight > 0 ? 'green' : 'amber'}`}>
                        {r.trustHops !== null ? `Hop ${r.trustHops} · trust ${r.wotTrustWeight}` : 'Outside WoT (0.0)'}
                      </span>
                      <span className="pill">WoT Score: {r.wotScore ?? 'N/A'}</span>
                      <span className="pill">
                        Bilateral: {r.wotVerifiedReceiptCount} trusted / {r.outsideWotReceiptCount} outside
                      </span>
                      {r.sybilWarning && <span className="pill red">⚠ Sybil Ring Suspected</span>}
                    </div>
                  </div>
                ))}
            </div>

            <h3>Portable Reputation Passport (Offline Cryptographic Proof)</h3>
            <div className="pill-row" style={{ marginBottom: 8 }}>
              <button className="btn" onClick={handleExportPassport}>
                Export My Passport
              </button>
              <button className="btn secondary" onClick={handleVerifyPassport}>
                Verify Passport JSON Offline
              </button>
            </div>
            <textarea
              className="mono"
              style={{ minHeight: 110, fontSize: '0.75rem' }}
              placeholder="Paste any docp-passport-1 JSON to verify every Schnorr signature offline..."
              value={passportInput}
              onChange={(e) => setPassportInput(e.target.value)}
            />
            {passportVerifyResult && <pre className="wire-event">{passportVerifyResult}</pre>}
          </section>
        </div>
      )}

      {tab === 'wire' && (
        <section className="card">
          <h2>Live Signed Nostr Events (Zero Central Backend)</h2>
          <p className="muted">
            Every event below is independently verified with BIP-340 Schnorr signatures. Notice that Kind{' '}
            <code>38403</code> (Acceptance) and <code>38404</code> (Chat) carry opaque NIP-44 v2 ciphertext on the wire.
          </p>
          <div className="item-list">
            {allEvents.map((ev) => (
              <div key={ev.id} className="wire-event">
                <div className="row-between" style={{ marginBottom: 4 }}>
                  <span className="pill accent">Kind {ev.kind}</span>
                  <span className="pill green">✓ BIP-340 Verified</span>
                  <span className="muted mono">
                    id:{ev.id.slice(0, 12)}… · pub:{shortKey(ev.pubkey)}
                  </span>
                </div>
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                  {JSON.stringify({ tags: ev.tags, content: ev.content }, null, 2)}
                </pre>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

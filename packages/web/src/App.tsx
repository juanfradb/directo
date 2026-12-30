import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  buildDirectoInviteUri,
  computeWebOfTrust,
  createAcceptanceEventAsync,
  createCoordinationMessageEventAsync,
  createIntentEvent,
  createIntentStatusUpdateEvent,
  createLocalSigner,
  createNip07Signer,
  createOfferEvent,
  createProviderProfileEvent,
  createReceiptEvent,
  createVouchEvent,
  decodeNpub,
  decryptAcceptanceAsync,
  decryptCoordinationMessageAsync,
  DOCP_KINDS,
  DOCP_PROTOCOL_TAG,
  encodeGeohash,
  encodeNpub,
  exportReputationPassport,
  generateKeyPair,
  generatePickupPin,
  geohashNeighbors,
  keyPairFromNsec,
  keyPairFromPrivateHex,
  parseDirectoInviteUri,
  parseIntent,
  parseOffer,
  parseProviderProfile,
  RelayPool,
  verifyEvent,
  verifyReputationPassport,
  type AcceptanceDisclosure,
  type CoordinationIntent,
  type CoordinationMessage,
  type DirectoSigner,
  type KeyPair,
  type Nip07Provider,
  type NostrEvent,
  type PaymentMethod,
  type ProviderOffer,
  type ProviderProfile,
  type RelayStatus,
  type ReputationPassport,
  type ServiceCategory,
  type VouchRelation,
} from '@directo/core';
import { MapPicker } from './MapPicker';
import { COPY, type Lang } from './i18n';

declare global {
  interface Window {
    nostr?: Nip07Provider;
  }
}

type TabId = 'request' | 'provide' | 'wot' | 'wire';

const ALL_PAYMENTS: PaymentMethod[] = ['cash', 'bank_transfer', 'lightning', 'cashu', 'barter'];
const ALL_CATEGORIES: ServiceCategory[] = ['ride', 'delivery', 'trade', 'errand', 'custom'];

const LOCAL_RELAY = 'ws://127.0.0.1:7777';
// Live-verified DOCP-1 compatible public Nostr relays (roundtrip tested)
const PUBLIC_RELAYS = [
  'wss://nostr.bitcoiner.social',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://nostr.mom',
  'wss://relay.damus.io',
];

const STORAGE_KEY_PRIMARY = 'directo_keypair_primary_v1';
const STORAGE_KEY_SECONDARY = 'directo_keypair_secondary_v1';
const STORAGE_KEY_EVENTS = 'directo_cached_events_v1';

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

function loadCachedEvents(): Map<string, NostrEvent> {
  const map = new Map<string, NostrEvent>();
  try {
    const raw = localStorage.getItem(STORAGE_KEY_EVENTS);
    if (!raw) return map;
    const arr = JSON.parse(raw) as NostrEvent[];
    for (const ev of arr) {
      if (verifyEvent(ev)) map.set(ev.id, ev);
    }
  } catch {
    // ignore corrupt cache
  }
  return map;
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
  const [nip07Signer, setNip07Signer] = useState<DirectoSigner | null>(null);
  const [showNsec, setShowNsec] = useState(false);

  const localKeyPair = activePersona === 'primary' ? primaryKey : secondaryKey;
  const activeSigner: DirectoSigner = useMemo(
    () => (nip07Signer && activePersona === 'primary' ? nip07Signer : createLocalSigner(localKeyPair.privateKeyHex)),
    [nip07Signer, activePersona, localKeyPair.privateKeyHex],
  );
  const activePubkeyHex = activeSigner.publicKeyHex;
  const activeNpub = useMemo(() => encodeNpub(activePubkeyHex), [activePubkeyHex]);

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
  const [events, setEvents] = useState<Map<string, NostrEvent>>(() => loadCachedEvents());
  const [demoIntentIds, setDemoIntentIds] = useState<Set<string>>(() => new Set());
  const [nearbyOnly, setNearbyOnly] = useState<boolean>(false);
  const [notice, setNotice] = useState<string>(
    '0% platform commission — every action is cryptographically signed on your device over open Nostr relays.',
  );
  const [qrSvg, setQrSvg] = useState<string>('');

  const [decryptedAcceptances, setDecryptedAcceptances] = useState<Map<string, AcceptanceDisclosure>>(new Map());
  const [decryptedMessages, setDecryptedMessages] = useState<CoordinationMessage[]>([]);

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
  const [referralTarget, setReferralTarget] = useState<Record<string, string>>({});

  // Chat, payment handle & receipt state
  const [chatText, setChatText] = useState('');
  const [paymentHandle, setPaymentHandle] = useState('');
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

  // Persist verified events locally for offline-first resilience
  useEffect(() => {
    try {
      const recent = Array.from(events.values())
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, 300);
      localStorage.setItem(STORAGE_KEY_EVENTS, JSON.stringify(recent));
    } catch {
      // ignore storage quota errors
    }
  }, [events]);

  const shareableWebInviteUrl = useMemo(() => {
    const origin =
      typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : 'https://directo.local/';
    const params = new URLSearchParams();
    params.set('peer', activeNpub);
    if (provName.trim()) params.set('label', provName.trim());
    for (const r of relays.slice(0, 2)) {
      params.append('relay', r);
    }
    return `${origin}?${params.toString()}`;
  }, [activeNpub, provName, relays]);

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

  // Async NIP-44 decryption (supports both local keypair and NIP-07 browser extensions)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const accMap = new Map<string, AcceptanceDisclosure>();
      const msgs: CoordinationMessage[] = [];
      for (const ev of allEvents) {
        if (ev.kind === DOCP_KINDS.ACCEPTANCE) {
          const dec = await decryptAcceptanceAsync(ev, activeSigner);
          if (dec && !accMap.has(dec.intentId)) {
            accMap.set(dec.intentId, dec);
          }
        } else if (ev.kind === DOCP_KINDS.COORDINATION_MSG) {
          const msg = await decryptCoordinationMessageAsync(ev, activeSigner);
          if (msg) msgs.push(msg);
        }
      }
      if (!cancelled) {
        msgs.sort((a, b) => a.createdAt - b.createdAt);
        setDecryptedAcceptances(accMap);
        setDecryptedMessages(msgs);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [allEvents, activeSigner]);

  const profiles = useMemo(() => {
    const map = new Map<string, ProviderProfile>();
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.PROVIDER_PROFILE) continue;
      const p = parseProviderProfile(ev);
      if (p && !map.has(p.pubkey)) map.set(p.pubkey, p);
    }
    return map;
  }, [allEvents]);

  const numericLat = Number(reqLat);
  const numericLng = Number(reqLng);
  const computedGeohash = useMemo(() => {
    if (!Number.isFinite(numericLat) || !Number.isFinite(numericLng)) return '69y7n';
    try {
      return encodeGeohash(numericLat, numericLng, 5);
    } catch {
      return '69y7n';
    }
  }, [numericLat, numericLng]);

  const nearbyCells = useMemo(() => new Set(geohashNeighbors(computedGeohash)), [computedGeohash]);

  const intents = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    const map = new Map<string, CoordinationIntent>();
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.INTENT) continue;
      const parsed = parseIntent(ev);
      if (!parsed) continue;
      const key = `${parsed.requesterPubkey}:${parsed.intentId}`;
      if (!map.has(key)) map.set(key, parsed);
    }
    return Array.from(map.values())
      .filter((i) => !(i.status === 'open' && i.expiration && i.expiration <= nowSec))
      .filter((i) => !nearbyOnly || !i.geohash || nearbyCells.has(i.geohash.slice(0, 5)))
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [allEvents, nearbyOnly, nearbyCells]);

  const offers = useMemo(() => {
    const list: ProviderOffer[] = [];
    for (const ev of allEvents) {
      if (ev.kind !== DOCP_KINDS.OFFER) continue;
      const o = parseOffer(ev);
      if (o) list.push(o);
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }, [allEvents]);

  const wot = useMemo(() => computeWebOfTrust(activePubkeyHex, allEvents), [activePubkeyHex, allEvents]);

  const myDirectCircle = useMemo(
    () => wot.activeVouches.filter((v) => v.voucherPubkey === activePubkeyHex && !v.revoked),
    [wot.activeVouches, activePubkeyHex],
  );

  async function signAndPublishDraft(draft: Omit<NostrEvent, 'id' | 'sig' | 'pubkey'>, okMsg: string) {
    const ev = await activeSigner.signEvent(draft);
    await publishEvent(ev, okMsg);
  }

  const isLocalOnlyRelayPool = useMemo(
    () => relays.every((r) => r.startsWith('ws://127.0.0.1') || r.startsWith('ws://localhost')),
    [relays],
  );

  async function publishEvent(ev: NostrEvent, okMsg: string, localOnly = false) {
    setEvents((prev) => {
      const next = new Map(prev);
      next.set(ev.id, ev);
      return next;
    });
    if (localOnly) {
      setNotice(`${okMsg} (local sandbox — 0 events sent to public relays)`);
      return;
    }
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
        setReqLat(pos.coords.latitude.toFixed(5));
        setReqLng(pos.coords.longitude.toFixed(5));
        setNotice('GPS updated locally — only the coarse 5-char geohash is ever broadcast publicly.');
      },
      (err) => setNotice(`GPS unavailable: ${err.message}`),
    );
  }

  async function handleConnectNip07() {
    if (!window.nostr) {
      setNotice('No NIP-07 extension detected (install Alby, nos2x, or Amber). Using local sovereign keypair.');
      return;
    }
    try {
      const signer = await createNip07Signer(window.nostr);
      setNip07Signer(signer);
      setActivePersona('primary');
      setNotice(`Connected NIP-07 hardware/extension signer: ${shortKey(signer.publicKeyHex)}`);
    } catch (err) {
      setNotice(`NIP-07 connection failed: ${String(err)}`);
    }
  }

  function handleDownloadKeyBackup() {
    const payload = JSON.stringify(
      {
        warning: 'Keep your nsec private. Anyone with this key controls your sovereign Directo/Nostr identity.',
        npub: localKeyPair.npub,
        nsec: localKeyPair.nsec,
        publicKeyHex: localKeyPair.publicKeyHex,
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `directo-key-backup-${localKeyPair.npub.slice(0, 12)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setNotice('Downloaded local sovereign key backup JSON.');
  }

  async function handlePublishIntent(e: React.FormEvent) {
    e.preventDefault();
    const draft = createIntentEvent(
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
      localKeyPair.privateKeyHex,
    );
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Published intent "${reqTitle}" in coarse geohash ${computedGeohash}`,
      );
    } else {
      await publishEvent(draft, `Published intent "${reqTitle}" in coarse geohash ${computedGeohash}`);
    }
  }

  async function handleUpdateIntentStatus(intent: CoordinationIntent, status: 'matched' | 'completed' | 'cancelled') {
    const draft = createIntentStatusUpdateEvent(intent, status, localKeyPair.privateKeyHex);
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Updated intent status → ${status}`,
      );
    } else {
      await publishEvent(draft, `Updated intent status → ${status}`);
    }
  }

  async function handlePublishProfile(e: React.FormEvent) {
    e.preventDefault();
    const draft = createProviderProfileEvent(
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
      localKeyPair.privateKeyHex,
    );
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Broadcast provider profile "${provName}"`,
      );
    } else {
      await publishEvent(draft, `Broadcast provider profile "${provName}"`);
    }
  }

  async function handleSubmitOffer(intent: CoordinationIntent) {
    const amount = Number(offerAmounts[intent.intentId] ?? intent.suggestedAmount ?? 8000);
    const etaMinutes = Number(offerEtas[intent.intentId] ?? 5);
    const note = offerNotes[intent.intentId] ?? 'Listo para salir ahora, sin intermediarios.';
    const draft = createOfferEvent(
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
      localKeyPair.privateKeyHex,
    );
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Sent signed offer (${amount} ${intent.currency}, ETA ${etaMinutes}m)`,
      );
    } else {
      await publishEvent(draft, `Sent signed offer (${amount} ${intent.currency}, ETA ${etaMinutes}m)`);
    }
  }

  async function handleAcceptOffer(intent: CoordinationIntent, offer: ProviderOffer) {
    const isDemo = demoIntentIds.has(intent.intentId) && !isLocalOnlyRelayPool;
    const pin = generatePickupPin();
    const ev = await createAcceptanceEventAsync(
      {
        intentId: intent.intentId,
        offerEventId: offer.offerEventId,
        providerPubkey: offer.providerPubkey,
        exactPickup: { address: reqExactPickup, lat: numericLat, lng: numericLng },
        exactDropoff: reqExactDropoff ? { address: reqExactDropoff } : undefined,
        pickupPin: pin,
        chosenPaymentMethod: offer.paymentMethods[0] ?? 'cash',
        note: 'Exact address encrypted via NIP-44 v2 strictly to your pubkey.',
      },
      activeSigner,
    );
    await publishEvent(ev, `Accepted offer & NIP-44 encrypted pickup (PIN ${pin})`, isDemo);
    if (!isDemo) {
      await handleUpdateIntentStatus(intent, 'matched');
    }
  }

  async function handleSendChat(
    intentId: string,
    recipientPubkey: string,
    opts?: { status?: 'en_route' | 'arrived' | 'completed'; paymentHandleText?: string; referredPubkey?: string },
  ) {
    if (opts?.referredPubkey) {
      const refName = profiles.get(opts.referredPubkey)?.name ?? shortKey(opts.referredPubkey);
      const ev = await createCoordinationMessageEventAsync(
        {
          intentId,
          kind: 'referral',
          referredPubkey: opts.referredPubkey,
          referredName: refName,
          message: `I'm currently busy, but I vouch for ${refName} from my Trusted Circle.`,
        },
        recipientPubkey,
        activeSigner,
      );
      await publishEvent(ev, `Forwarded trusted peer ${refName} to requester`);
      return;
    }

    if (opts?.paymentHandleText) {
      const handle = opts.paymentHandleText.trim();
      if (!handle) return;
      const ev = await createCoordinationMessageEventAsync(
        {
          intentId,
          kind: 'payment_info',
          paymentHandle: handle,
          message: `Encrypted payment handle: ${handle}`,
        },
        recipientPubkey,
        activeSigner,
      );
      setPaymentHandle('');
      await publishEvent(ev, 'Sent NIP-44 encrypted payment details');
      return;
    }

    const text = opts?.status ? `Status update: ${opts.status}` : chatText.trim();
    if (!text) return;
    const ev = await createCoordinationMessageEventAsync(
      {
        intentId,
        kind: opts?.status ? 'status' : 'chat',
        status: opts?.status,
        message: text,
      },
      recipientPubkey,
      activeSigner,
    );
    setChatText('');
    await publishEvent(ev, 'Sent NIP-44 encrypted message');
  }

  async function handleSignReceipt(intent: CoordinationIntent, offer: ProviderOffer, role: 'requester' | 'provider') {
    const counterpartyPubkey = role === 'requester' ? offer.providerPubkey : intent.requesterPubkey;
    const draft = createReceiptEvent(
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
      localKeyPair.privateKeyHex,
      activePubkeyHex,
    );
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Signed portable completion receipt (${role}, ${receiptRating}★)`,
      );
    } else {
      await publishEvent(draft, `Signed portable completion receipt (${role}, ${receiptRating}★)`);
    }
    if (role === 'requester') {
      await handleUpdateIntentStatus(intent, 'completed');
    }
  }

  async function handleVouch(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseDirectoInviteUri(vouchInput);
    const targetHex = parsed?.pubkeyHex ?? (/^[0-9a-f]{64}$/i.test(vouchInput.trim()) ? vouchInput.trim().toLowerCase() : null);
    if (!targetHex) {
      setNotice('Invalid npub, hex pubkey, or directo:// invite URI');
      return;
    }
    const draft = createVouchEvent(
      {
        targetPubkey: targetHex,
        relation: vouchRelation,
        weight: Number(vouchWeight) || 0.9,
        note: vouchNote,
      },
      localKeyPair.privateKeyHex,
    );
    setVouchInput('');
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Published Circle Vouch for ${shortKey(targetHex)}`,
      );
    } else {
      await publishEvent(draft, `Published Circle Vouch for ${shortKey(targetHex)}`);
    }
  }

  async function handleVouchIncomingInvite() {
    if (!incomingInvite) return;
    const draft = createVouchEvent(
      {
        targetPubkey: incomingInvite.pubkeyHex,
        relation: 'direct_client',
        weight: 0.95,
        note: `Added via direct QR/link invite${incomingInvite.label ? ` (${incomingInvite.label})` : ''}`,
      },
      localKeyPair.privateKeyHex,
    );
    if (activeSigner.kind === 'nip07') {
      await signAndPublishDraft(
        { kind: draft.kind, created_at: draft.created_at, tags: draft.tags, content: draft.content },
        `Added ${incomingInvite.label ?? shortKey(incomingInvite.pubkeyHex)} to your Trusted Circle`,
      );
    } else {
      await publishEvent(draft, `Added ${incomingInvite.label ?? shortKey(incomingInvite.pubkeyHex)} to your Trusted Circle`);
    }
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

    setDemoIntentIds((prev) => new Set(prev).add(parsedDemoIntent.intentId));
    const localOnly = !isLocalOnlyRelayPool;
    for (const ev of batch) {
      await publishEvent(ev, 'Seeded live neighborhood scenario', localOnly);
    }
    setNotice(
      localOnly
        ? `Seeded ${batch.length} locally signed Nostr events (Honest 2-hop WoT Driver vs 4-sockpuppet Sybil ring) — kept out of public relays.`
        : `Seeded ${batch.length} signed Nostr events onto local relay: Honest 2-hop WoT Driver vs 4-sockpuppet Sybil ring.`,
    );
  }

  function handleExportPassport() {
    const passport = exportReputationPassport(activePubkeyHex, allEvents);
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
      setNip07Signer(null);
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
          <span className="pill purple mono" title={activeNpub}>
            {activeSigner.kind === 'nip07' ? 'NIP-07: ' : 'Key: '}
            {shortKey(activePubkeyHex)}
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
            <strong>🤝 Direct Peer Invite:</strong> {incomingInvite.label ? `${incomingInvite.label} ` : ''}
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
              {t.privacyHintPrefix} (<code className="mono">{computedGeohash}</code>) {t.privacyHintSuffix}
            </p>
            <form className="form-grid" onSubmit={handlePublishIntent}>
              <MapPicker
                lat={Number.isFinite(numericLat) ? numericLat : -34.5889}
                lng={Number.isFinite(numericLng) ? numericLng : -58.4305}
                geohash={computedGeohash}
                onSelect={(lat, lng) => {
                  setReqLat(String(lat));
                  setReqLng(String(lng));
                }}
                legendPublic={t.mapPublic}
                legendPrivate={t.mapPrivate}
              />

              <div className="form-row">
                <label>
                  {t.category}
                  <select value={reqCategory} onChange={(e) => setReqCategory(e.target.value as ServiceCategory)}>
                    {ALL_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t.suggestedPrice}
                  <div className="form-row">
                    <input value={reqAmount} onChange={(e) => setReqAmount(e.target.value)} />
                    <input value={reqCurrency} onChange={(e) => setReqCurrency(e.target.value)} />
                  </div>
                </label>
              </div>
              <label>
                {t.publicTitle}
                <input value={reqTitle} onChange={(e) => setReqTitle(e.target.value)} required />
              </label>
              <label>
                {t.publicNotes}
                <input value={reqDesc} onChange={(e) => setReqDesc(e.target.value)} />
              </label>
              <div className="form-row">
                <label>
                  {t.coarseOrigin}
                  <input value={reqOrigin} onChange={(e) => setReqOrigin(e.target.value)} />
                </label>
                <label>
                  {t.coarseDest}
                  <input value={reqDest} onChange={(e) => setReqDest(e.target.value)} />
                </label>
              </div>
              <div className="form-row">
                <label>
                  🔒 {t.exactPickup}
                  <input value={reqExactPickup} onChange={(e) => setReqExactPickup(e.target.value)} />
                </label>
                <label>
                  🔒 {t.exactDropoff}
                  <input value={reqExactDropoff} onChange={(e) => setReqExactDropoff(e.target.value)} />
                </label>
              </div>
              <div>
                <div className="muted" style={{ marginBottom: 6 }}>
                  {t.paymentRails}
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
            <div className="row-between" style={{ marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>{t.activeIntents}</h2>
              <button
                type="button"
                className={`chip-toggle ${nearbyOnly ? 'on' : ''}`}
                onClick={() => setNearbyOnly(!nearbyOnly)}
              >
                {nearbyOnly ? `📍 Nearby (${computedGeohash} + 8 cells)` : '🌐 All Zones'}
              </button>
            </div>
            <div className="item-list">
              {intents.length === 0 && <p className="muted">{t.noIntents}</p>}
              {intents.map((intent) => {
                const intentOffers = offers.filter((o) => o.intentId === intent.intentId);
                const accepted = decryptedAcceptances.get(intent.intentId);
                const acceptedOffer = intentOffers.find((o) => o.offerEventId === accepted?.offerEventId);
                const intentMsgs = decryptedMessages.filter((m) => m.intentId === intent.intentId);
                const statusBadge =
                  intent.status === 'matched'
                    ? 'green'
                    : intent.status === 'cancelled'
                      ? 'red'
                      : intent.status === 'completed'
                        ? 'purple'
                        : 'accent';

                return (
                  <div key={intent.eventId} className="item-box">
                    <div className="row-between">
                      <strong>{intent.title}</strong>
                      <div className="pill-row">
                        <span className={`pill ${statusBadge}`}>{intent.status}</span>
                        <span className="pill accent">
                          {intent.category} · geo:{intent.geohash}
                        </span>
                      </div>
                    </div>
                    <p className="muted" style={{ margin: '4px 0 8px' }}>
                      {intent.description} · {intent.suggestedAmount ?? '—'} {intent.currency} ·{' '}
                      <span className="mono">{shortKey(intent.requesterPubkey)}</span>
                    </p>

                    {intent.requesterPubkey === activePubkeyHex && intent.status === 'open' && (
                      <div style={{ marginBottom: 8 }}>
                        <button
                          className="btn red"
                          onClick={() => handleUpdateIntentStatus(intent, 'cancelled')}
                        >
                          {t.cancelIntent}
                        </button>
                      </div>
                    )}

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
                          <div style={{ marginTop: 8, display: 'grid', gap: 4 }}>
                            {intentMsgs.map((m) => (
                              <div key={m.eventId} className="muted">
                                [{shortKey(m.senderPubkey)}]: {m.message}{' '}
                                {m.paymentHandle && (
                                  <button
                                    className="chip-toggle on"
                                    style={{ marginLeft: 6 }}
                                    onClick={() => {
                                      navigator.clipboard?.writeText(m.paymentHandle!).catch(() => {});
                                      setNotice(`Copied payment handle: ${m.paymentHandle}`);
                                    }}
                                  >
                                    Copy
                                  </button>
                                )}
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
                                activePubkeyHex === accepted.requesterPubkey
                                  ? accepted.providerPubkey
                                  : accepted.requesterPubkey,
                              )
                            }
                          >
                            {t.send}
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
                                  activePubkeyHex === intent.requesterPubkey ? 'requester' : 'provider',
                                )
                              }
                            >
                              {t.cosignReceipt}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Incoming Circle Referrals */}
                    {intentMsgs
                      .filter((m) => m.kind === 'referral' && m.referredPubkey)
                      .map((ref) => (
                        <div key={ref.eventId} className="encrypted-box">
                          <strong>🤝 Trusted Circle Referral:</strong> {ref.message} (
                          <code className="mono">{shortKey(ref.referredPubkey!)}</code>)
                        </div>
                      ))}

                    <div style={{ marginTop: 10, display: 'grid', gap: 8 }}>
                      {intentOffers.length === 0 && <div className="muted">{t.waitingOffers}</div>}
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
                                  ⚠ SYBIL WARNING ({rep.outsideWotReceiptCount} outside-WoT receipts)
                                </span>
                              )}
                            </div>
                            {offer.note && <div className="muted">{offer.note}</div>}
                            {intent.requesterPubkey === activePubkeyHex && !accepted && intent.status === 'open' && (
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
            <h2>{t.providerHeading}</h2>
            <p className="muted">{t.providerHint}</p>
            <form className="form-grid" onSubmit={handlePublishProfile}>
              <label>
                {t.displayName}
                <input value={provName} onChange={(e) => setProvName(e.target.value)} required />
              </label>
              <label>
                {t.vehicleSpecialty}
                <input value={provVehicle} onChange={(e) => setProvVehicle(e.target.value)} />
              </label>
              <label>
                {t.bio}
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
                {t.broadcastProfile}
              </button>
            </form>
          </section>

          <section className="card">
            <h2>{t.openRequests}</h2>
            <div className="item-list">
              {intents.map((intent) => {
                const accepted = decryptedAcceptances.get(intent.intentId);
                return (
                  <div key={intent.eventId} className="item-box">
                    <div className="row-between">
                      <strong>{intent.title}</strong>
                      <div className="pill-row">
                        <span className="pill">{intent.status}</span>
                        <span className="pill accent">geo:{intent.geohash}</span>
                      </div>
                    </div>
                    <div className="muted" style={{ margin: '4px 0 8px' }}>
                      {intent.coarseOrigin} {intent.coarseDestination ? `→ ${intent.coarseDestination}` : ''} ·{' '}
                      {intent.suggestedAmount ?? '—'} {intent.currency}
                    </div>
                    {accepted && accepted.providerPubkey === activePubkeyHex ? (
                      <div className="encrypted-box">
                        <strong>🔓 Accepted! Decrypted Exact Pickup:</strong> {accepted.exactPickup.address} (PIN{' '}
                        <strong>{accepted.pickupPin}</strong>)
                        <div className="pill-row" style={{ marginTop: 8 }}>
                          <button
                            className="btn secondary"
                            onClick={() =>
                              handleSendChat(intent.intentId, accepted.requesterPubkey, { status: 'en_route' })
                            }
                          >
                            En Route
                          </button>
                          <button
                            className="btn secondary"
                            onClick={() =>
                              handleSendChat(intent.intentId, accepted.requesterPubkey, { status: 'arrived' })
                            }
                          >
                            Arrived
                          </button>
                          <button
                            className="btn green"
                            onClick={() =>
                              handleSendChat(intent.intentId, accepted.requesterPubkey, { status: 'completed' })
                            }
                          >
                            Completed
                          </button>
                        </div>
                        <div className="row-between" style={{ marginTop: 8 }}>
                          <input
                            placeholder={t.paymentHandlePlaceholder}
                            value={paymentHandle}
                            onChange={(e) => setPaymentHandle(e.target.value)}
                            style={{ flex: 1 }}
                          />
                          <button
                            className="btn secondary"
                            onClick={() =>
                              handleSendChat(intent.intentId, accepted.requesterPubkey, {
                                paymentHandleText: paymentHandle,
                              })
                            }
                          >
                            {t.sendPaymentInfo}
                          </button>
                        </div>
                      </div>
                    ) : intent.status === 'open' ? (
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
                          {t.sendOffer}
                        </button>
                        {myDirectCircle.length > 0 && (
                          <div className="row-between">
                            <select
                              value={referralTarget[intent.intentId] ?? myDirectCircle[0].targetPubkey}
                              onChange={(e) =>
                                setReferralTarget({ ...referralTarget, [intent.intentId]: e.target.value })
                              }
                              style={{ flex: 1 }}
                            >
                              {myDirectCircle.map((v) => (
                                <option key={v.targetPubkey} value={v.targetPubkey}>
                                  {profiles.get(v.targetPubkey)?.name ?? shortKey(v.targetPubkey)} ({v.relation})
                                </option>
                              ))}
                            </select>
                            <button
                              className="btn secondary"
                              onClick={() =>
                                handleSendChat(intent.intentId, intent.requesterPubkey, {
                                  referredPubkey: referralTarget[intent.intentId] ?? myDirectCircle[0].targetPubkey,
                                })
                              }
                            >
                              {t.forwardCircle}
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="muted">Intent is {intent.status}.</div>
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
            <h2>{t.identityQrHeading}</h2>
            <div className="item-box" style={{ marginBottom: 12 }}>
              <div className="row-between" style={{ alignItems: 'flex-start' }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div className="muted" style={{ marginBottom: 6 }}>
                    {t.qrHelp}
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
                    {nip07Signer ? (
                      <button className="btn secondary" onClick={() => setNip07Signer(null)}>
                        {t.disconnectNip07}
                      </button>
                    ) : (
                      <button className="btn secondary" onClick={handleConnectNip07}>
                        {t.connectNip07}
                      </button>
                    )}
                  </div>
                  {activeSigner.kind === 'local' && (
                    <div className="pill-row" style={{ marginBottom: 8 }}>
                      <button className="btn secondary" onClick={() => setShowNsec(!showNsec)}>
                        {showNsec ? t.hideNsec : t.revealNsec}
                      </button>
                      <button className="btn secondary" onClick={handleDownloadKeyBackup}>
                        {t.downloadBackup}
                      </button>
                    </div>
                  )}
                  {showNsec && activeSigner.kind === 'local' && (
                    <div className="item-box warn" style={{ marginBottom: 8, wordBreak: 'break-all' }}>
                      <div className="muted">Private key (NEVER share):</div>
                      <code className="mono" style={{ fontSize: '0.72rem' }}>
                        {localKeyPair.nsec}
                      </code>
                    </div>
                  )}
                  <div className="muted" style={{ fontSize: '0.72rem', wordBreak: 'break-all' }}>
                    <code className="mono">{buildDirectoInviteUri(activePubkeyHex, relays)}</code>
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
              <h3>{t.vouchHeading}</h3>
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
                {t.vouchBtn}
              </button>
            </form>

            <hr style={{ borderColor: 'var(--border)', margin: '16px 0' }} />

            <h3>{t.relaysHeading}</h3>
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
            <h2>{t.wotHeading}</h2>
            <div className="item-list" style={{ marginBottom: 14 }}>
              {Array.from(wot.reputations.values())
                .filter((r) => r.pubkey !== activePubkeyHex)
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

            <h3>{t.passportHeading}</h3>
            <div className="pill-row" style={{ marginBottom: 8 }}>
              <button className="btn" onClick={handleExportPassport}>
                {t.exportPassport}
              </button>
              <button className="btn secondary" onClick={handleVerifyPassport}>
                {t.verifyPassport}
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
          <h2>{t.wireHeading}</h2>
          <p className="muted">{t.wireHelp}</p>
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

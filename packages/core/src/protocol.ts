import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import {
  decodeNpub,
  encodeNpub,
  nip44Decrypt,
  nip44Encrypt,
  sha256Hex,
  signEvent,
  verifyEvent,
} from './crypto.js';
import {
  DOCP_KINDS,
  DOCP_PROTOCOL_TAG,
  type AcceptanceDisclosure,
  type AcceptanceDisclosureInput,
  type AvailabilityStatus,
  type CircleVouch,
  type CircleVouchInput,
  type CompletionReceipt,
  type CompletionReceiptInput,
  type CoordinationIntent,
  type CoordinationIntentInput,
  type CoordinationMessage,
  type CoordinationMessagePayload,
  type IntentStatus,
  type IntentTier,
  type NostrEvent,
  type PaymentMethod,
  type ProviderOffer,
  type ProviderOfferInput,
  type ProviderProfile,
  type ProviderProfileInput,
  type ReceiptOutcome,
  type ReceiptRole,
  type ServiceCategory,
  type VouchRelation,
} from './types.js';

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function getTagValue(tags: string[][], name: string): string | undefined {
  return tags.find((t) => t[0] === name)?.[1];
}

function getTagValues(tags: string[][], name: string): string[] {
  return tags.filter((t) => t[0] === name && typeof t[1] === 'string').map((t) => t[1]);
}

export function generateIntentId(): string {
  return bytesToHex(randomBytes(8));
}

export function generatePickupPin(): string {
  const bytes = randomBytes(2);
  const num = ((bytes[0] << 8) | bytes[1]) % 9000 + 1000;
  return String(num);
}

export function computeJobCommitmentHash(params: {
  intentId: string;
  offerEventId: string;
  requesterPubkey: string;
  providerPubkey: string;
}): string {
  return sha256Hex(
    `${params.intentId}|${params.offerEventId}|${params.requesterPubkey.toLowerCase()}|${params.providerPubkey.toLowerCase()}`,
  );
}

// --- 38400: Provider Profile ---

export function createProviderProfileEvent(
  input: ProviderProfileInput,
  privateKeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const coarseGeo = input.geohash.slice(0, 5);
  const tags: string[][] = [
    ['d', 'profile'],
    ['t', DOCP_PROTOCOL_TAG],
    ['g', coarseGeo],
    ['status', input.status],
    ...input.categories.map((c) => ['c', c]),
    ...input.paymentMethods.map((p) => ['pay', p]),
  ];
  if (coarseGeo.length >= 4) {
    tags.push(['g', coarseGeo.slice(0, 4)]);
  }
  const content = JSON.stringify({
    name: input.name,
    bio: input.bio,
    vehicle: input.vehicle,
    baseCurrency: input.baseCurrency,
    languages: input.languages ?? ['es', 'en'],
  });
  return signEvent({ kind: DOCP_KINDS.PROVIDER_PROFILE, created_at: createdAt, tags, content }, privateKeyHex);
}

export function parseProviderProfile(event: NostrEvent): ProviderProfile | null {
  if (event.kind !== DOCP_KINDS.PROVIDER_PROFILE || !verifyEvent(event)) return null;
  try {
    const body = JSON.parse(event.content) as Record<string, unknown>;
    const geos = getTagValues(event.tags, 'g').sort((a, b) => b.length - a.length);
    return {
      pubkey: event.pubkey,
      eventId: event.id,
      createdAt: event.created_at,
      name: String(body.name ?? 'Anonymous Provider'),
      bio: String(body.bio ?? ''),
      vehicle: body.vehicle ? String(body.vehicle) : undefined,
      baseCurrency: String(body.baseCurrency ?? 'USD'),
      languages: Array.isArray(body.languages) ? body.languages.map(String) : undefined,
      geohash: geos[0] ?? '',
      status: (getTagValue(event.tags, 'status') as AvailabilityStatus) ?? 'online',
      categories: getTagValues(event.tags, 'c') as ServiceCategory[],
      paymentMethods: getTagValues(event.tags, 'pay') as PaymentMethod[],
    };
  } catch {
    return null;
  }
}

// --- 38401: Service / Ride Intent ---

export function createIntentEvent(
  input: CoordinationIntentInput,
  privateKeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const intentId = input.intentId ?? generateIntentId();
  const coarseGeo = input.geohash.slice(0, 5);
  const status: IntentStatus = input.status ?? 'open';
  const tier: IntentTier = input.tier ?? 'open';
  const tags: string[][] = [
    ['d', intentId],
    ['t', DOCP_PROTOCOL_TAG],
    ['c', input.category],
    ['g', coarseGeo],
    ['status', status],
    ['tier', tier],
    ...input.paymentMethods.map((p) => ['pay', p]),
  ];
  if (coarseGeo.length >= 4) {
    tags.push(['g', coarseGeo.slice(0, 4)]);
  }
  if (input.targetProviders?.length) {
    for (const pk of input.targetProviders) {
      tags.push(['p', pk]);
    }
  }
  if (input.expiresInSeconds && input.expiresInSeconds > 0) {
    tags.push(['expiration', String(createdAt + input.expiresInSeconds)]);
  }

  const content = JSON.stringify({
    title: input.title,
    description: input.description,
    coarseOrigin: input.coarseOrigin,
    coarseDestination: input.coarseDestination,
    estimatedDistanceKm: input.estimatedDistanceKm,
    suggestedAmount: input.suggestedAmount,
    currency: input.currency,
    paymentMethods: input.paymentMethods,
  });

  return signEvent({ kind: DOCP_KINDS.INTENT, created_at: createdAt, tags, content }, privateKeyHex);
}

export function parseIntent(event: NostrEvent): CoordinationIntent | null {
  if (event.kind !== DOCP_KINDS.INTENT || !verifyEvent(event)) return null;
  try {
    const intentId = getTagValue(event.tags, 'd');
    if (!intentId) return null;
    const body = JSON.parse(event.content) as Record<string, unknown>;
    const geos = getTagValues(event.tags, 'g').sort((a, b) => b.length - a.length);
    const expStr = getTagValue(event.tags, 'expiration');
    return {
      intentId,
      requesterPubkey: event.pubkey,
      eventId: event.id,
      createdAt: event.created_at,
      category: (getTagValue(event.tags, 'c') as ServiceCategory) ?? 'ride',
      geohash: geos[0] ?? '',
      status: (getTagValue(event.tags, 'status') as IntentStatus) ?? 'open',
      tier: (getTagValue(event.tags, 'tier') as IntentTier) ?? 'open',
      targetProviders: getTagValues(event.tags, 'p'),
      expiration: expStr ? Number(expStr) : undefined,
      title: String(body.title ?? ''),
      description: String(body.description ?? ''),
      coarseOrigin: String(body.coarseOrigin ?? ''),
      coarseDestination: body.coarseDestination ? String(body.coarseDestination) : undefined,
      estimatedDistanceKm: typeof body.estimatedDistanceKm === 'number' ? body.estimatedDistanceKm : undefined,
      suggestedAmount: typeof body.suggestedAmount === 'number' ? body.suggestedAmount : undefined,
      currency: String(body.currency ?? 'USD'),
      paymentMethods: Array.isArray(body.paymentMethods)
        ? (body.paymentMethods as PaymentMethod[])
        : (getTagValues(event.tags, 'pay') as PaymentMethod[]),
    };
  } catch {
    return null;
  }
}

// --- 38402: Provider Offer ---

export function createOfferEvent(
  input: ProviderOfferInput,
  privateKeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const tags: string[][] = [
    ['t', DOCP_PROTOCOL_TAG],
    ['e', input.intentEventId],
    ['a', `${DOCP_KINDS.INTENT}:${input.requesterPubkey}:${input.intentId}`],
    ['p', input.requesterPubkey],
    ['d_intent', input.intentId],
  ];
  const content = JSON.stringify({
    intentId: input.intentId,
    amount: input.amount,
    currency: input.currency,
    etaMinutes: input.etaMinutes,
    paymentMethods: input.paymentMethods,
    note: input.note ?? '',
  });
  return signEvent({ kind: DOCP_KINDS.OFFER, created_at: createdAt, tags, content }, privateKeyHex);
}

export function parseOffer(event: NostrEvent): ProviderOffer | null {
  if (event.kind !== DOCP_KINDS.OFFER || !verifyEvent(event)) return null;
  try {
    const body = JSON.parse(event.content) as Record<string, unknown>;
    const intentId = getTagValue(event.tags, 'd_intent') ?? String(body.intentId ?? '');
    const intentEventId = getTagValue(event.tags, 'e') ?? '';
    const requesterPubkey = getTagValue(event.tags, 'p') ?? '';
    if (!intentId || !requesterPubkey) return null;
    return {
      offerEventId: event.id,
      providerPubkey: event.pubkey,
      createdAt: event.created_at,
      intentId,
      intentEventId,
      requesterPubkey,
      amount: Number(body.amount ?? 0),
      currency: String(body.currency ?? 'USD'),
      etaMinutes: Number(body.etaMinutes ?? 5),
      paymentMethods: Array.isArray(body.paymentMethods) ? (body.paymentMethods as PaymentMethod[]) : [],
      note: body.note ? String(body.note) : undefined,
    };
  } catch {
    return null;
  }
}

// --- 38403: Bilateral Acceptance & Progressive Encrypted Location Disclosure ---

export function createAcceptanceEvent(
  input: AcceptanceDisclosureInput,
  requesterPrivateKeyHex: string,
  requesterPubkeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const tags: string[][] = [
    ['t', DOCP_PROTOCOL_TAG],
    ['e', input.offerEventId],
    ['a', `${DOCP_KINDS.INTENT}:${requesterPubkeyHex}:${input.intentId}`],
    ['p', input.providerPubkey],
    ['d_intent', input.intentId],
  ];
  const plaintext = JSON.stringify({
    intentId: input.intentId,
    offerEventId: input.offerEventId,
    exactPickup: input.exactPickup,
    exactDropoff: input.exactDropoff,
    pickupPin: input.pickupPin,
    chosenPaymentMethod: input.chosenPaymentMethod,
    note: input.note ?? '',
  });
  const encrypted = nip44Encrypt(plaintext, requesterPrivateKeyHex, input.providerPubkey);
  return signEvent(
    { kind: DOCP_KINDS.ACCEPTANCE, created_at: createdAt, tags, content: encrypted },
    requesterPrivateKeyHex,
  );
}

export function decryptAcceptance(
  event: NostrEvent,
  viewerPrivateKeyHex: string,
  viewerPubkeyHex: string,
): AcceptanceDisclosure | null {
  if (event.kind !== DOCP_KINDS.ACCEPTANCE || !verifyEvent(event)) return null;
  const providerPubkey = getTagValue(event.tags, 'p');
  if (!providerPubkey) return null;
  const counterparty = viewerPubkeyHex === event.pubkey ? providerPubkey : event.pubkey;
  if (viewerPubkeyHex !== event.pubkey && viewerPubkeyHex !== providerPubkey) {
    return null; // Not a participant — cannot decrypt
  }
  try {
    const plaintext = nip44Decrypt(event.content, viewerPrivateKeyHex, counterparty);
    const body = JSON.parse(plaintext) as Record<string, unknown>;
    return {
      acceptanceEventId: event.id,
      requesterPubkey: event.pubkey,
      providerPubkey,
      createdAt: event.created_at,
      intentId: String(body.intentId ?? getTagValue(event.tags, 'd_intent') ?? ''),
      offerEventId: String(body.offerEventId ?? getTagValue(event.tags, 'e') ?? ''),
      exactPickup: body.exactPickup as AcceptanceDisclosure['exactPickup'],
      exactDropoff: body.exactDropoff as AcceptanceDisclosure['exactDropoff'],
      pickupPin: String(body.pickupPin ?? ''),
      chosenPaymentMethod: body.chosenPaymentMethod as PaymentMethod,
      note: body.note ? String(body.note) : undefined,
    };
  } catch {
    return null;
  }
}

// --- 38404: Encrypted Coordination / Chat / Status / Circle Referral ---

export function createCoordinationMessageEvent(
  payload: CoordinationMessagePayload,
  recipientPubkey: string,
  senderPrivateKeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const tags: string[][] = [
    ['t', DOCP_PROTOCOL_TAG],
    ['d_intent', payload.intentId],
    ['p', recipientPubkey],
  ];
  const encrypted = nip44Encrypt(JSON.stringify(payload), senderPrivateKeyHex, recipientPubkey);
  return signEvent(
    { kind: DOCP_KINDS.COORDINATION_MSG, created_at: createdAt, tags, content: encrypted },
    senderPrivateKeyHex,
  );
}

export function decryptCoordinationMessage(
  event: NostrEvent,
  viewerPrivateKeyHex: string,
  viewerPubkeyHex: string,
): CoordinationMessage | null {
  if (event.kind !== DOCP_KINDS.COORDINATION_MSG || !verifyEvent(event)) return null;
  const recipientPubkey = getTagValue(event.tags, 'p');
  if (!recipientPubkey) return null;
  if (viewerPubkeyHex !== event.pubkey && viewerPubkeyHex !== recipientPubkey) return null;
  const counterparty = viewerPubkeyHex === event.pubkey ? recipientPubkey : event.pubkey;
  try {
    const body = JSON.parse(nip44Decrypt(event.content, viewerPrivateKeyHex, counterparty)) as CoordinationMessagePayload;
    return {
      ...body,
      eventId: event.id,
      senderPubkey: event.pubkey,
      recipientPubkey,
      createdAt: event.created_at,
    };
  } catch {
    return null;
  }
}

// --- 38405: Bilateral Completion Receipt ---

export function createReceiptEvent(
  input: CompletionReceiptInput,
  authorPrivateKeyHex: string,
  authorPubkeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const rating = Math.max(1, Math.min(5, Math.round(input.rating)));
  const outcome: ReceiptOutcome = input.outcome ?? 'completed';
  const requesterPubkey = input.role === 'requester' ? authorPubkeyHex : input.counterpartyPubkey;
  const providerPubkey = input.role === 'provider' ? authorPubkeyHex : input.counterpartyPubkey;
  const jobCommitmentHash = computeJobCommitmentHash({
    intentId: input.intentId,
    offerEventId: input.offerEventId,
    requesterPubkey,
    providerPubkey,
  });

  const tags: string[][] = [
    ['d', `${input.intentId}:${input.counterpartyPubkey}`],
    ['t', DOCP_PROTOCOL_TAG],
    ['d_intent', input.intentId],
    ['e', input.offerEventId],
    ['p', input.counterpartyPubkey],
    ['role', input.role],
    ['rating', String(rating)],
    ['outcome', outcome],
  ];

  const content = JSON.stringify({
    intentId: input.intentId,
    offerEventId: input.offerEventId,
    category: input.category,
    amountSettled: input.amountSettled,
    currency: input.currency,
    paymentMethod: input.paymentMethod,
    rating,
    tags: input.tags ?? [],
    review: input.review ?? '',
    jobCommitmentHash,
  });

  return signEvent({ kind: DOCP_KINDS.RECEIPT, created_at: createdAt, tags, content }, authorPrivateKeyHex);
}

export function parseReceipt(event: NostrEvent): CompletionReceipt | null {
  if (event.kind !== DOCP_KINDS.RECEIPT || !verifyEvent(event)) return null;
  try {
    const body = JSON.parse(event.content) as Record<string, unknown>;
    const counterpartyPubkey = getTagValue(event.tags, 'p');
    const role = getTagValue(event.tags, 'role') as ReceiptRole | undefined;
    const intentId = getTagValue(event.tags, 'd_intent') ?? String(body.intentId ?? '');
    const offerEventId = getTagValue(event.tags, 'e') ?? String(body.offerEventId ?? '');
    if (!counterpartyPubkey || !role || !intentId || !offerEventId) return null;
    if (role !== 'requester' && role !== 'provider') return null;

    const requesterPubkey = role === 'requester' ? event.pubkey : counterpartyPubkey;
    const providerPubkey = role === 'provider' ? event.pubkey : counterpartyPubkey;
    const expectedHash = computeJobCommitmentHash({
      intentId,
      offerEventId,
      requesterPubkey,
      providerPubkey,
    });
    const jobCommitmentHash = String(body.jobCommitmentHash ?? '');
    if (jobCommitmentHash !== expectedHash) return null;

    const rating = Number(body.rating ?? getTagValue(event.tags, 'rating') ?? 0);
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) return null;

    return {
      authorPubkey: event.pubkey,
      eventId: event.id,
      createdAt: event.created_at,
      intentId,
      offerEventId,
      counterpartyPubkey,
      role,
      category: (body.category as ServiceCategory) ?? 'ride',
      amountSettled: Number(body.amountSettled ?? 0),
      currency: String(body.currency ?? 'USD'),
      paymentMethod: (body.paymentMethod as PaymentMethod) ?? 'cash',
      rating,
      outcome: (getTagValue(event.tags, 'outcome') as ReceiptOutcome) ?? 'completed',
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      review: body.review ? String(body.review) : undefined,
      jobCommitmentHash,
    };
  } catch {
    return null;
  }
}

// --- 38406: Circle Vouch ---

export function createVouchEvent(
  input: CircleVouchInput,
  privateKeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  const revoked = Boolean(input.revoked);
  const weight = revoked ? 0 : Math.max(0.1, Math.min(1, Number(input.weight)));
  const tags: string[][] = [
    ['d', input.targetPubkey],
    ['t', DOCP_PROTOCOL_TAG],
    ['p', input.targetPubkey],
    ['relation', input.relation],
    ['weight', weight.toFixed(2)],
  ];
  const content = JSON.stringify({
    note: input.note ?? '',
    revoked,
  });
  return signEvent({ kind: DOCP_KINDS.VOUCH, created_at: createdAt, tags, content }, privateKeyHex);
}

export function parseVouch(event: NostrEvent): CircleVouch | null {
  if (event.kind !== DOCP_KINDS.VOUCH || !verifyEvent(event)) return null;
  try {
    const targetPubkey = getTagValue(event.tags, 'p') ?? getTagValue(event.tags, 'd');
    if (!targetPubkey || targetPubkey === event.pubkey) return null; // No self-vouching
    const body = JSON.parse(event.content) as Record<string, unknown>;
    const revoked = Boolean(body.revoked);
    const weight = revoked ? 0 : Math.max(0, Math.min(1, Number(getTagValue(event.tags, 'weight') ?? 0.5)));
    return {
      voucherPubkey: event.pubkey,
      targetPubkey,
      eventId: event.id,
      createdAt: event.created_at,
      relation: (getTagValue(event.tags, 'relation') as VouchRelation) ?? 'direct_client',
      weight,
      note: body.note ? String(body.note) : undefined,
      revoked,
    };
  } catch {
    return null;
  }
}

export function createIntentStatusUpdateEvent(
  intent: CoordinationIntent,
  newStatus: IntentStatus,
  privateKeyHex: string,
  createdAt = nowSec(),
): NostrEvent {
  return createIntentEvent(
    {
      intentId: intent.intentId,
      category: intent.category,
      geohash: intent.geohash,
      title: intent.title,
      description: intent.description,
      coarseOrigin: intent.coarseOrigin,
      coarseDestination: intent.coarseDestination,
      estimatedDistanceKm: intent.estimatedDistanceKm,
      suggestedAmount: intent.suggestedAmount,
      currency: intent.currency,
      paymentMethods: intent.paymentMethods,
      tier: intent.tier,
      status: newStatus,
      targetProviders: intent.targetProviders,
      expiresInSeconds:
        intent.expiration && intent.expiration > createdAt ? intent.expiration - createdAt : undefined,
    },
    privateKeyHex,
    Math.max(createdAt, intent.createdAt + 1),
  );
}

// --- Async Signer-Aware Builders (NIP-07 + Local Keypair compatible) ---

export async function signEventWithSigner(
  draft: Omit<import('./types.js').UnsignedNostrEvent, 'pubkey'>,
  signer: import('./signer.js').DirectoSigner,
): Promise<NostrEvent> {
  return signer.signEvent(draft);
}

export async function createAcceptanceEventAsync(
  input: AcceptanceDisclosureInput,
  signer: import('./signer.js').DirectoSigner,
  createdAt = nowSec(),
): Promise<NostrEvent> {
  const tags: string[][] = [
    ['t', DOCP_PROTOCOL_TAG],
    ['e', input.offerEventId],
    ['a', `${DOCP_KINDS.INTENT}:${signer.publicKeyHex}:${input.intentId}`],
    ['p', input.providerPubkey],
    ['d_intent', input.intentId],
  ];
  const plaintext = JSON.stringify({
    intentId: input.intentId,
    offerEventId: input.offerEventId,
    exactPickup: input.exactPickup,
    exactDropoff: input.exactDropoff,
    pickupPin: input.pickupPin,
    chosenPaymentMethod: input.chosenPaymentMethod,
    note: input.note ?? '',
  });
  const encrypted = await signer.nip44Encrypt(input.providerPubkey, plaintext);
  return signer.signEvent({ kind: DOCP_KINDS.ACCEPTANCE, created_at: createdAt, tags, content: encrypted });
}

export async function decryptAcceptanceAsync(
  event: NostrEvent,
  signer: import('./signer.js').DirectoSigner,
): Promise<AcceptanceDisclosure | null> {
  if (event.kind !== DOCP_KINDS.ACCEPTANCE || !verifyEvent(event)) return null;
  const providerPubkey = getTagValue(event.tags, 'p');
  if (!providerPubkey) return null;
  if (signer.publicKeyHex !== event.pubkey && signer.publicKeyHex !== providerPubkey) {
    return null;
  }
  const counterparty = signer.publicKeyHex === event.pubkey ? providerPubkey : event.pubkey;
  try {
    const plaintext = await signer.nip44Decrypt(counterparty, event.content);
    const body = JSON.parse(plaintext) as Record<string, unknown>;
    return {
      acceptanceEventId: event.id,
      requesterPubkey: event.pubkey,
      providerPubkey,
      createdAt: event.created_at,
      intentId: String(body.intentId ?? getTagValue(event.tags, 'd_intent') ?? ''),
      offerEventId: String(body.offerEventId ?? getTagValue(event.tags, 'e') ?? ''),
      exactPickup: body.exactPickup as AcceptanceDisclosure['exactPickup'],
      exactDropoff: body.exactDropoff as AcceptanceDisclosure['exactDropoff'],
      pickupPin: String(body.pickupPin ?? ''),
      chosenPaymentMethod: body.chosenPaymentMethod as PaymentMethod,
      note: body.note ? String(body.note) : undefined,
    };
  } catch {
    return null;
  }
}

export async function createCoordinationMessageEventAsync(
  payload: CoordinationMessagePayload,
  recipientPubkey: string,
  signer: import('./signer.js').DirectoSigner,
  createdAt = nowSec(),
): Promise<NostrEvent> {
  const tags: string[][] = [
    ['t', DOCP_PROTOCOL_TAG],
    ['d_intent', payload.intentId],
    ['p', recipientPubkey],
  ];
  const encrypted = await signer.nip44Encrypt(recipientPubkey, JSON.stringify(payload));
  return signer.signEvent({ kind: DOCP_KINDS.COORDINATION_MSG, created_at: createdAt, tags, content: encrypted });
}

export async function decryptCoordinationMessageAsync(
  event: NostrEvent,
  signer: import('./signer.js').DirectoSigner,
): Promise<CoordinationMessage | null> {
  if (event.kind !== DOCP_KINDS.COORDINATION_MSG || !verifyEvent(event)) return null;
  const recipientPubkey = getTagValue(event.tags, 'p');
  if (!recipientPubkey) return null;
  if (signer.publicKeyHex !== event.pubkey && signer.publicKeyHex !== recipientPubkey) return null;
  const counterparty = signer.publicKeyHex === event.pubkey ? recipientPubkey : event.pubkey;
  try {
    const body = JSON.parse(await signer.nip44Decrypt(counterparty, event.content)) as CoordinationMessagePayload;
    return {
      ...body,
      eventId: event.id,
      senderPubkey: event.pubkey,
      recipientPubkey,
      createdAt: event.created_at,
    };
  } catch {
    return null;
  }
}

// --- Sovereign Direct Invite URI (directo://peer/<npub>?relay=...) ---

export interface DirectoInvite {
  pubkeyHex: string;
  npub: string;
  relays: string[];
  label?: string;
}

export function buildDirectoInviteUri(pubkeyHex: string, relays: string[], label?: string): string {
  const npub = encodeNpub(pubkeyHex);
  const params = new URLSearchParams();
  for (const r of relays) {
    params.append('relay', r);
  }
  if (label) params.set('label', label);
  const qs = params.toString();
  return `directo://peer/${npub}${qs ? `?${qs}` : ''}`;
}

export function parseDirectoInviteUri(uri: string): DirectoInvite | null {
  try {
    const trimmed = uri.trim();
    if (trimmed.startsWith('npub1')) {
      return { pubkeyHex: decodeNpub(trimmed), npub: trimmed, relays: [] };
    }
    const normalized = trimmed.replace(/^directo:\/\//i, 'https://');
    const url = new URL(normalized);
    const parts = url.pathname.split('/').filter(Boolean);
    const npub = parts[0] === 'peer' ? parts[1] : parts[0];
    if (!npub || !npub.startsWith('npub1')) return null;
    const pubkeyHex = decodeNpub(npub);
    return {
      pubkeyHex,
      npub,
      relays: url.searchParams.getAll('relay'),
      label: url.searchParams.get('label') ?? undefined,
    };
  } catch {
    return null;
  }
}

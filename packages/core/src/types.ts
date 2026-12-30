export interface UnsignedNostrEvent {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

export interface NostrEvent extends UnsignedNostrEvent {
  id: string;
  sig: string;
}

export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  '#e'?: string[];
  '#p'?: string[];
  '#d'?: string[];
  '#t'?: string[];
  '#g'?: string[];
  '#c'?: string[];
  '#a'?: string[];
  [tagFilter: `#${string}`]: string[] | undefined;
}

export const DOCP_PROTOCOL_TAG = 'docp-1';

export const DOCP_KINDS = {
  PROVIDER_PROFILE: 38400,
  INTENT: 38401,
  OFFER: 38402,
  ACCEPTANCE: 38403,
  COORDINATION_MSG: 38404,
  RECEIPT: 38405,
  VOUCH: 38406,
} as const;

export type ServiceCategory = 'ride' | 'delivery' | 'trade' | 'errand' | 'custom';

export type PaymentMethod = 'cash' | 'bank_transfer' | 'lightning' | 'cashu' | 'barter';

export type AvailabilityStatus = 'online' | 'busy' | 'offline';

export type IntentStatus = 'open' | 'matched' | 'completed' | 'cancelled';

export type IntentTier = 'open' | 'circle';

export type VouchRelation = 'direct_client' | 'fellow_provider' | 'neighbor' | 'coop_member' | 'friend';

export interface ProviderProfileInput {
  name: string;
  bio: string;
  vehicle?: string;
  categories: ServiceCategory[];
  paymentMethods: PaymentMethod[];
  geohash: string;
  status: AvailabilityStatus;
  baseCurrency: string;
  languages?: string[];
}

export interface ProviderProfile extends ProviderProfileInput {
  pubkey: string;
  eventId: string;
  createdAt: number;
}

export interface CoordinationIntentInput {
  intentId?: string;
  category: ServiceCategory;
  geohash: string;
  title: string;
  description: string;
  coarseOrigin: string;
  coarseDestination?: string;
  estimatedDistanceKm?: number;
  suggestedAmount?: number;
  currency: string;
  paymentMethods: PaymentMethod[];
  tier?: IntentTier;
  status?: IntentStatus;
  targetProviders?: string[];
  expiresInSeconds?: number;
}

export interface CoordinationIntent extends Omit<CoordinationIntentInput, 'intentId' | 'tier' | 'status'> {
  intentId: string;
  tier: IntentTier;
  status: IntentStatus;
  requesterPubkey: string;
  eventId: string;
  createdAt: number;
  expiration?: number;
}

export interface ProviderOfferInput {
  intentId: string;
  intentEventId: string;
  requesterPubkey: string;
  amount: number;
  currency: string;
  etaMinutes: number;
  paymentMethods: PaymentMethod[];
  note?: string;
}

export interface ProviderOffer extends ProviderOfferInput {
  offerEventId: string;
  providerPubkey: string;
  createdAt: number;
}

export interface ExactLocation {
  address: string;
  lat?: number;
  lng?: number;
}

export interface AcceptanceDisclosureInput {
  intentId: string;
  offerEventId: string;
  providerPubkey: string;
  exactPickup: ExactLocation;
  exactDropoff?: ExactLocation;
  pickupPin: string;
  chosenPaymentMethod: PaymentMethod;
  note?: string;
}

export interface AcceptanceDisclosure extends AcceptanceDisclosureInput {
  acceptanceEventId: string;
  requesterPubkey: string;
  createdAt: number;
}

export type LiveStatus = 'en_route' | 'arrived' | 'in_progress' | 'completed';

export interface CoordinationMessagePayload {
  intentId: string;
  kind: 'status' | 'chat' | 'payment_info' | 'referral';
  status?: LiveStatus;
  message: string;
  referredPubkey?: string;
  referredName?: string;
  paymentRail?: PaymentMethod;
  paymentHandle?: string;
}

export interface CoordinationMessage extends CoordinationMessagePayload {
  eventId: string;
  senderPubkey: string;
  recipientPubkey: string;
  createdAt: number;
}

export type ReceiptRole = 'requester' | 'provider';
export type ReceiptOutcome = 'completed' | 'cancelled' | 'disputed';

export interface CompletionReceiptInput {
  intentId: string;
  offerEventId: string;
  counterpartyPubkey: string;
  role: ReceiptRole;
  category: ServiceCategory;
  amountSettled: number;
  currency: string;
  paymentMethod: PaymentMethod;
  rating: number; // 1..5
  outcome?: ReceiptOutcome;
  tags?: string[];
  review?: string;
}

export interface CompletionReceipt extends CompletionReceiptInput {
  outcome: ReceiptOutcome;
  tags: string[];
  jobCommitmentHash: string;
  authorPubkey: string;
  eventId: string;
  createdAt: number;
}

export interface CircleVouchInput {
  targetPubkey: string;
  relation: VouchRelation;
  weight: number; // 0..1
  note?: string;
  revoked?: boolean;
}

export interface CircleVouch extends CircleVouchInput {
  revoked: boolean;
  voucherPubkey: string;
  eventId: string;
  createdAt: number;
}

export interface VerifiedBilateralReceipt {
  intentId: string;
  offerEventId: string;
  jobCommitmentHash: string;
  requesterPubkey: string;
  providerPubkey: string;
  requesterReceipt: CompletionReceipt;
  providerReceipt: CompletionReceipt;
  completedAt: number;
}

export interface PeerReputation {
  pubkey: string;
  trustHops: number | null; // 0 = ego, 1..3 = WoT hops, null = outside WoT
  wotTrustWeight: number; // 0..1 direct/transitive trust weight from ego
  wotScore: number | null; // 1..5 personalized weighted score (null if 0 trusted reviews)
  verifiedBilateralCount: number;
  wotVerifiedReceiptCount: number;
  outsideWotReceiptCount: number;
  unconfirmedReceiptCount: number;
  vouchedBy: Array<{ pubkey: string; relation: VouchRelation; weight: number; note?: string }>;
  topTags: string[];
  sybilWarning: boolean;
}

export interface ReputationPassport {
  version: 'docp-passport-1';
  subjectPubkey: string;
  exportedAt: number;
  events: NostrEvent[];
}

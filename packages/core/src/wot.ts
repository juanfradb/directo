import { verifyEvent } from './crypto.js';
import { parseReceipt, parseVouch } from './protocol.js';
import {
  DOCP_KINDS,
  type CircleVouch,
  type CompletionReceipt,
  type NostrEvent,
  type PeerReputation,
  type ReputationPassport,
  type VerifiedBilateralReceipt,
} from './types.js';

const HOP_DECAY: Record<number, number> = {
  1: 0.85,
  2: 0.55,
  3: 0.25,
};

const MAX_HOPS = 3;

export interface WebOfTrustSnapshot {
  egoPubkey: string;
  trustWeights: Map<string, { weight: number; hops: number }>;
  bilateralReceipts: VerifiedBilateralReceipt[];
  unconfirmedReceipts: CompletionReceipt[];
  activeVouches: CircleVouch[];
  reputations: Map<string, PeerReputation>;
}

/**
 * Keeps only the latest addressable event per (kind, pubkey, d-tag) after verifying signatures.
 */
function deduplicateLatestAddressable(events: NostrEvent[], kind: number): NostrEvent[] {
  const latest = new Map<string, NostrEvent>();
  for (const ev of events) {
    if (ev.kind !== kind) continue;
    if (!verifyEvent(ev)) continue;
    const dTag = ev.tags.find((t) => t[0] === 'd')?.[1] ?? ev.id;
    const key = `${ev.kind}:${ev.pubkey}:${dTag}`;
    const prev = latest.get(key);
    if (!prev || ev.created_at > prev.created_at || (ev.created_at === prev.created_at && ev.id < prev.id)) {
      latest.set(key, ev);
    }
  }
  return Array.from(latest.values());
}

/**
 * Pairs cryptographically verified requester & provider completion receipts into
 * bilateral receipts. Single-sided claims cannot masquerade as mutual proof.
 */
export function extractBilateralReceipts(events: NostrEvent[]): {
  bilateral: VerifiedBilateralReceipt[];
  unconfirmed: CompletionReceipt[];
} {
  const receiptEvents = deduplicateLatestAddressable(events, DOCP_KINDS.RECEIPT);
  const parsed: CompletionReceipt[] = [];
  for (const ev of receiptEvents) {
    const r = parseReceipt(ev);
    if (r) parsed.push(r);
  }

  const byJob = new Map<string, { requester?: CompletionReceipt; provider?: CompletionReceipt }>();
  for (const r of parsed) {
    // Disallow self-dealing receipts (same key as both requester and provider)
    if (r.authorPubkey === r.counterpartyPubkey) continue;
    const slot = byJob.get(r.jobCommitmentHash) ?? {};
    if (r.role === 'requester') slot.requester = r;
    else slot.provider = r;
    byJob.set(r.jobCommitmentHash, slot);
  }

  const bilateral: VerifiedBilateralReceipt[] = [];
  const unconfirmed: CompletionReceipt[] = [];

  for (const slot of byJob.values()) {
    const req = slot.requester;
    const prov = slot.provider;
    if (
      req &&
      prov &&
      req.counterpartyPubkey === prov.authorPubkey &&
      prov.counterpartyPubkey === req.authorPubkey &&
      req.intentId === prov.intentId &&
      req.offerEventId === prov.offerEventId
    ) {
      bilateral.push({
        intentId: req.intentId,
        offerEventId: req.offerEventId,
        jobCommitmentHash: req.jobCommitmentHash,
        requesterPubkey: req.authorPubkey,
        providerPubkey: prov.authorPubkey,
        requesterReceipt: req,
        providerReceipt: prov,
        completedAt: Math.max(req.createdAt, prov.createdAt),
      });
    } else {
      if (req) unconfirmed.push(req);
      if (prov) unconfirmed.push(prov);
    }
  }

  bilateral.sort((a, b) => b.completedAt - a.completedAt);
  return { bilateral, unconfirmed };
}

/**
 * Computes a subjective, Sybil-resistant Web-of-Trust snapshot from `egoPubkey`'s perspective.
 * No central server or global consensus is needed — every participant computes trust locally.
 */
export function computeWebOfTrust(egoPubkey: string, events: NostrEvent[]): WebOfTrustSnapshot {
  const vouchEvents = deduplicateLatestAddressable(events, DOCP_KINDS.VOUCH);
  const activeVouches: CircleVouch[] = [];
  const outgoing = new Map<string, CircleVouch[]>();
  const incoming = new Map<string, CircleVouch[]>();

  for (const ev of vouchEvents) {
    const v = parseVouch(ev);
    if (!v || v.revoked || v.weight <= 0) continue;
    activeVouches.push(v);
    const outList = outgoing.get(v.voucherPubkey) ?? [];
    outList.push(v);
    outgoing.set(v.voucherPubkey, outList);

    const inList = incoming.get(v.targetPubkey) ?? [];
    inList.push(v);
    incoming.set(v.targetPubkey, inList);
  }

  // Bounded damped trust propagation from ego (max depth 3, highest-trust path wins)
  const trustWeights = new Map<string, { weight: number; hops: number }>();
  trustWeights.set(egoPubkey, { weight: 1.0, hops: 0 });

  let frontier = new Set<string>([egoPubkey]);
  for (let hop = 1; hop <= MAX_HOPS; hop++) {
    const decay = HOP_DECAY[hop];
    const nextFrontier = new Set<string>();
    for (const node of frontier) {
      const parentTrust = trustWeights.get(node);
      if (!parentTrust) continue;
      const edges = outgoing.get(node) ?? [];
      for (const edge of edges) {
        const propagated = Math.min(1, parentTrust.weight * edge.weight * decay);
        const existing = trustWeights.get(edge.targetPubkey);
        if (!existing || propagated > existing.weight) {
          trustWeights.set(edge.targetPubkey, { weight: propagated, hops: hop });
          nextFrontier.add(edge.targetPubkey);
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }

  const { bilateral, unconfirmed } = extractBilateralReceipts(events);

  // Collect all known peer pubkeys across vouches & receipts
  const allPeers = new Set<string>([egoPubkey]);
  for (const v of activeVouches) {
    allPeers.add(v.voucherPubkey);
    allPeers.add(v.targetPubkey);
  }
  for (const b of bilateral) {
    allPeers.add(b.requesterPubkey);
    allPeers.add(b.providerPubkey);
  }
  for (const u of unconfirmed) {
    allPeers.add(u.authorPubkey);
    allPeers.add(u.counterpartyPubkey);
  }

  const reputations = new Map<string, PeerReputation>();

  for (const peer of allPeers) {
    const trustEntry = trustWeights.get(peer);
    const wotTrustWeight = trustEntry ? Number(trustEntry.weight.toFixed(4)) : 0;
    const trustHops = trustEntry ? trustEntry.hops : null;

    // Reviews ABOUT `peer` inside bilateral receipts (counterparty's rating of `peer`)
    let weightedSum = 0;
    let totalWeight = 0;
    let verifiedBilateralCount = 0;
    let wotVerifiedReceiptCount = 0;
    let outsideWotReceiptCount = 0;
    const pairCount = new Map<string, number>();
    const tagCounts = new Map<string, number>();

    for (const b of bilateral) {
      let reviewerPubkey: string | null = null;
      let receiptAboutPeer: CompletionReceipt | null = null;

      if (b.providerPubkey === peer) {
        reviewerPubkey = b.requesterPubkey;
        receiptAboutPeer = b.requesterReceipt;
      } else if (b.requesterPubkey === peer) {
        reviewerPubkey = b.providerPubkey;
        receiptAboutPeer = b.providerReceipt;
      }

      if (!reviewerPubkey || !receiptAboutPeer) continue;
      verifiedBilateralCount++;

      const reviewerTrust = trustWeights.get(reviewerPubkey);
      if (reviewerTrust && reviewerTrust.weight > 0) {
        wotVerifiedReceiptCount++;
        // Diminishing marginal weight per repeated pair (1 / sqrt(k)) prevents collusion farming
        const k = (pairCount.get(reviewerPubkey) ?? 0) + 1;
        pairCount.set(reviewerPubkey, k);
        const effWeight = reviewerTrust.weight / Math.sqrt(k);
        weightedSum += receiptAboutPeer.rating * effWeight;
        totalWeight += effWeight;
        for (const tag of receiptAboutPeer.tags) {
          tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
        }
      } else {
        outsideWotReceiptCount++;
      }
    }

    const unconfirmedReceiptCount = unconfirmed.filter((u) => u.counterpartyPubkey === peer).length;

    // Trusted introducers who vouched for `peer`
    const vouchedBy = (incoming.get(peer) ?? [])
      .filter((v) => (trustWeights.get(v.voucherPubkey)?.weight ?? 0) > 0)
      .map((v) => ({
        pubkey: v.voucherPubkey,
        relation: v.relation,
        weight: v.weight,
        note: v.note,
      }));

    const topTags = Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([tag]) => tag);

    const wotScore = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(2)) : null;

    // Flag Sybil suspicion if peer has many bilateral receipts exclusively outside the viewer's WoT and 0 trusted vouches
    const sybilWarning = outsideWotReceiptCount >= 3 && wotVerifiedReceiptCount === 0 && vouchedBy.length === 0;

    reputations.set(peer, {
      pubkey: peer,
      trustHops,
      wotTrustWeight,
      wotScore,
      verifiedBilateralCount,
      wotVerifiedReceiptCount,
      outsideWotReceiptCount,
      unconfirmedReceiptCount,
      vouchedBy,
      topTags,
      sybilWarning,
    });
  }

  return {
    egoPubkey,
    trustWeights,
    bilateralReceipts: bilateral,
    unconfirmedReceipts: unconfirmed,
    activeVouches,
    reputations,
  };
}

/**
 * Exports a self-contained, cryptographically verifiable Reputation Passport for `subjectPubkey`.
 * Any user can carry their reputation across any compatible app or verify it completely offline.
 */
export function exportReputationPassport(subjectPubkey: string, allEvents: NostrEvent[]): ReputationPassport {
  const relevant = new Map<string, NostrEvent>();

  for (const ev of allEvents) {
    if (!verifyEvent(ev)) continue;
    const involvesSubject =
      ev.pubkey === subjectPubkey ||
      ev.tags.some((t) => t[0] === 'p' && t[1] === subjectPubkey);

    if (
      involvesSubject &&
      (ev.kind === DOCP_KINDS.PROVIDER_PROFILE ||
        ev.kind === DOCP_KINDS.RECEIPT ||
        ev.kind === DOCP_KINDS.VOUCH)
    ) {
      relevant.set(ev.id, ev);
    }
  }

  return {
    version: 'docp-passport-1',
    subjectPubkey,
    exportedAt: Math.floor(Date.now() / 1000),
    events: Array.from(relevant.values()).sort((a, b) => a.created_at - b.created_at),
  };
}

export interface PassportVerificationResult {
  valid: boolean;
  subjectPubkey: string;
  validEventCount: number;
  invalidEventIds: string[];
  bilateralReceipts: VerifiedBilateralReceipt[];
  vouchCount: number;
  averageRawRating: number | null;
}

/**
 * Independently verifies a Portable Reputation Passport offline (zero server trust).
 */
export function verifyReputationPassport(passport: ReputationPassport): PassportVerificationResult {
  const invalidEventIds: string[] = [];
  const validEvents: NostrEvent[] = [];

  for (const ev of passport.events) {
    if (verifyEvent(ev)) validEvents.push(ev);
    else invalidEventIds.push(ev?.id ?? 'unknown');
  }

  const { bilateral } = extractBilateralReceipts(validEvents);
  const subjectBilateral = bilateral.filter(
    (b) => b.providerPubkey === passport.subjectPubkey || b.requesterPubkey === passport.subjectPubkey,
  );

  const ratings = subjectBilateral.map((b) =>
    b.providerPubkey === passport.subjectPubkey ? b.requesterReceipt.rating : b.providerReceipt.rating,
  );
  const averageRawRating =
    ratings.length > 0 ? Number((ratings.reduce((s, r) => s + r, 0) / ratings.length).toFixed(2)) : null;

  const vouches = deduplicateLatestAddressable(validEvents, DOCP_KINDS.VOUCH)
    .map(parseVouch)
    .filter((v): v is CircleVouch => Boolean(v && !v.revoked && v.targetPubkey === passport.subjectPubkey));

  return {
    valid: passport.version === 'docp-passport-1' && invalidEventIds.length === 0,
    subjectPubkey: passport.subjectPubkey,
    validEventCount: validEvents.length,
    invalidEventIds,
    bilateralReceipts: subjectBilateral,
    vouchCount: vouches.length,
    averageRawRating,
  };
}

import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { extract as hkdfExtract, expand as hkdfExpand } from '@noble/hashes/hkdf';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes, concatBytes } from '@noble/hashes/utils';
import { chacha20 } from '@noble/ciphers/chacha';
import { bech32, base64 } from '@scure/base';
import type { NostrEvent, UnsignedNostrEvent } from './types.js';

export interface KeyPair {
  privateKeyHex: string;
  publicKeyHex: string;
  nsec: string;
  npub: string;
}

const NIP44_VERSION = 2;
const NIP44_SALT = utf8ToBytes('nip44-v2');
const MIN_PLAINTEXT_SIZE = 1;
const MAX_PLAINTEXT_SIZE = 65535;

export function generateKeyPair(): KeyPair {
  const privBytes = schnorr.utils.randomPrivateKey();
  const privateKeyHex = bytesToHex(privBytes);
  return keyPairFromPrivateHex(privateKeyHex);
}

export function keyPairFromPrivateHex(privateKeyHex: string): KeyPair {
  const normalized = privateKeyHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error('Invalid private key hex: expected 64 hex characters');
  }
  const pubBytes = schnorr.getPublicKey(normalized);
  const publicKeyHex = bytesToHex(pubBytes);
  return {
    privateKeyHex: normalized,
    publicKeyHex,
    nsec: encodeNsec(normalized),
    npub: encodeNpub(publicKeyHex),
  };
}

export function keyPairFromNsec(nsec: string): KeyPair {
  return keyPairFromPrivateHex(decodeNsec(nsec));
}

export function encodeNpub(publicKeyHex: string): string {
  const words = bech32.toWords(hexToBytes(publicKeyHex));
  return bech32.encode('npub', words, 1000);
}

export function decodeNpub(npub: string): string {
  const decoded = bech32.decode(npub.trim() as `${string}1${string}`, 1000);
  if (decoded.prefix !== 'npub') {
    throw new Error(`Expected npub prefix, got ${decoded.prefix}`);
  }
  const bytes = bech32.fromWords(decoded.words);
  if (bytes.length !== 32) {
    throw new Error('Invalid npub length');
  }
  return bytesToHex(bytes);
}

export function encodeNsec(privateKeyHex: string): string {
  const words = bech32.toWords(hexToBytes(privateKeyHex));
  return bech32.encode('nsec', words, 1000);
}

export function decodeNsec(nsec: string): string {
  const decoded = bech32.decode(nsec.trim() as `${string}1${string}`, 1000);
  if (decoded.prefix !== 'nsec') {
    throw new Error(`Expected nsec prefix, got ${decoded.prefix}`);
  }
  const bytes = bech32.fromWords(decoded.words);
  if (bytes.length !== 32) {
    throw new Error('Invalid nsec length');
  }
  return bytesToHex(bytes);
}

export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? utf8ToBytes(input) : input;
  return bytesToHex(sha256(data));
}

export function serializeEventForId(event: UnsignedNostrEvent): string {
  return JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
}

export function computeEventId(event: UnsignedNostrEvent): string {
  return sha256Hex(serializeEventForId(event));
}

export function signEvent(
  draft: Omit<UnsignedNostrEvent, 'pubkey'> & { pubkey?: string },
  privateKeyHex: string,
): NostrEvent {
  const pubkey = draft.pubkey ?? bytesToHex(schnorr.getPublicKey(privateKeyHex));
  const unsigned: UnsignedNostrEvent = {
    pubkey,
    created_at: draft.created_at,
    kind: draft.kind,
    tags: draft.tags,
    content: draft.content,
  };
  const id = computeEventId(unsigned);
  const sig = bytesToHex(schnorr.sign(id, privateKeyHex));
  return { ...unsigned, id, sig };
}

export function verifyEvent(event: NostrEvent): boolean {
  try {
    if (
      !event ||
      typeof event.id !== 'string' ||
      typeof event.pubkey !== 'string' ||
      typeof event.sig !== 'string' ||
      typeof event.kind !== 'number' ||
      typeof event.created_at !== 'number' ||
      !Array.isArray(event.tags) ||
      typeof event.content !== 'string'
    ) {
      return false;
    }
    if (!/^[0-9a-f]{64}$/.test(event.id)) return false;
    if (!/^[0-9a-f]{64}$/.test(event.pubkey)) return false;
    if (!/^[0-9a-f]{128}$/.test(event.sig)) return false;
    const expectedId = computeEventId({
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
    });
    if (expectedId !== event.id) return false;
    return schnorr.verify(event.sig, event.id, event.pubkey);
  } catch {
    return false;
  }
}

// --- NIP-44 v2 Authenticated Encryption ---

export function calcNip44PaddedLen(unpaddedLen: number): number {
  if (!Number.isInteger(unpaddedLen) || unpaddedLen < MIN_PLAINTEXT_SIZE || unpaddedLen > MAX_PLAINTEXT_SIZE) {
    throw new Error(`Invalid NIP-44 plaintext length: ${unpaddedLen}`);
  }
  if (unpaddedLen <= 32) return 32;
  const nextPower = 1 << (Math.floor(Math.log2(unpaddedLen - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((unpaddedLen - 1) / chunk) + 1);
}

function padNip44(plaintext: string): Uint8Array {
  const unpadded = utf8ToBytes(plaintext);
  const len = unpadded.length;
  const paddedLen = calcNip44PaddedLen(len);
  const out = new Uint8Array(2 + paddedLen);
  out[0] = (len >> 8) & 0xff;
  out[1] = len & 0xff;
  out.set(unpadded, 2);
  return out;
}

function unpadNip44(padded: Uint8Array): string {
  if (padded.length < 2 + 32) {
    throw new Error('Invalid NIP-44 padded payload');
  }
  const unpaddedLen = (padded[0] << 8) | padded[1];
  if (unpaddedLen < MIN_PLAINTEXT_SIZE || unpaddedLen > MAX_PLAINTEXT_SIZE) {
    throw new Error('Invalid NIP-44 unpadded length');
  }
  const expectedPaddedLen = calcNip44PaddedLen(unpaddedLen);
  if (padded.length !== 2 + expectedPaddedLen) {
    throw new Error('Invalid NIP-44 padding size');
  }
  // Verify zero padding bytes
  for (let i = 2 + unpaddedLen; i < padded.length; i++) {
    if (padded[i] !== 0) {
      throw new Error('Non-zero NIP-44 padding byte');
    }
  }
  return new TextDecoder().decode(padded.subarray(2, 2 + unpaddedLen));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function getNip44ConversationKey(privateKeyHex: string, recipientPublicKeyHex: string): Uint8Array {
  // secp256k1 ECDH using compressed even-Y point (02 || x) per NIP-44 v2
  const sharedPoint = secp256k1.getSharedSecret(privateKeyHex, '02' + recipientPublicKeyHex);
  const sharedX = sharedPoint.subarray(1, 33);
  return hkdfExtract(sha256, sharedX, NIP44_SALT);
}

function getNip44MessageKeys(conversationKey: Uint8Array, nonce: Uint8Array) {
  if (conversationKey.length !== 32) throw new Error('Invalid conversation key length');
  if (nonce.length !== 32) throw new Error('Invalid nonce length');
  const keys = hkdfExpand(sha256, conversationKey, nonce, 76);
  return {
    chachaKey: keys.subarray(0, 32),
    chachaNonce: keys.subarray(32, 44),
    hmacKey: keys.subarray(44, 76),
  };
}

export function nip44Encrypt(
  plaintext: string,
  senderPrivateKeyHex: string,
  recipientPublicKeyHex: string,
  customNonce?: Uint8Array,
): string {
  const conversationKey = getNip44ConversationKey(senderPrivateKeyHex, recipientPublicKeyHex);
  const nonce = customNonce ?? randomBytes(32);
  const { chachaKey, chachaNonce, hmacKey } = getNip44MessageKeys(conversationKey, nonce);
  const padded = padNip44(plaintext);
  const ciphertext = chacha20(chachaKey, chachaNonce, padded);
  const mac = hmac(sha256, hmacKey, concatBytes(nonce, ciphertext));
  const payload = concatBytes(new Uint8Array([NIP44_VERSION]), nonce, ciphertext, mac);
  return base64.encode(payload);
}

export function nip44Decrypt(
  payloadBase64: string,
  recipientPrivateKeyHex: string,
  senderPublicKeyHex: string,
): string {
  if (payloadBase64.length === 0 || payloadBase64[0] === '#') {
    throw new Error('Unsupported NIP-44 encryption version');
  }
  const raw = base64.decode(payloadBase64);
  if (raw.length < 1 + 32 + 34 + 32) {
    throw new Error('NIP-44 payload too short');
  }
  if (raw[0] !== NIP44_VERSION) {
    throw new Error(`Unsupported NIP-44 version: ${raw[0]}`);
  }
  const nonce = raw.subarray(1, 33);
  const ciphertext = raw.subarray(33, raw.length - 32);
  const mac = raw.subarray(raw.length - 32);
  const conversationKey = getNip44ConversationKey(recipientPrivateKeyHex, senderPublicKeyHex);
  const { chachaKey, chachaNonce, hmacKey } = getNip44MessageKeys(conversationKey, nonce);
  const expectedMac = hmac(sha256, hmacKey, concatBytes(nonce, ciphertext));
  if (!constantTimeEqual(mac, expectedMac)) {
    throw new Error('Invalid NIP-44 MAC: authentication failed');
  }
  const padded = chacha20(chachaKey, chachaNonce, ciphertext);
  return unpadNip44(padded);
}

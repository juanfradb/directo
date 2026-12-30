import {
  keyPairFromPrivateHex,
  nip44Decrypt,
  nip44Encrypt,
  signEvent,
  type KeyPair,
} from './crypto.js';
import type { NostrEvent, UnsignedNostrEvent } from './types.js';

/**
 * Pluggable signer abstraction supporting both local sovereign keypairs and
 * NIP-07 browser extensions (Alby, nos2x, Amber/nsecBunker, etc.) without
 * ever exposing private keys to the web page.
 */
export interface DirectoSigner {
  readonly kind: 'local' | 'nip07';
  readonly publicKeyHex: string;
  signEvent(draft: Omit<UnsignedNostrEvent, 'pubkey'>): Promise<NostrEvent>;
  nip44Encrypt(recipientPubkeyHex: string, plaintext: string): Promise<string>;
  nip44Decrypt(senderPubkeyHex: string, ciphertext: string): Promise<string>;
}

export interface Nip07Provider {
  getPublicKey(): Promise<string>;
  signEvent(event: UnsignedNostrEvent): Promise<NostrEvent>;
  nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
}

export function createLocalSigner(privateKeyHex: string): DirectoSigner & { keyPair: KeyPair } {
  const keyPair = keyPairFromPrivateHex(privateKeyHex);
  return {
    kind: 'local',
    keyPair,
    publicKeyHex: keyPair.publicKeyHex,
    async signEvent(draft) {
      return signEvent({ ...draft, pubkey: keyPair.publicKeyHex }, keyPair.privateKeyHex);
    },
    async nip44Encrypt(recipientPubkeyHex, plaintext) {
      return nip44Encrypt(plaintext, keyPair.privateKeyHex, recipientPubkeyHex);
    },
    async nip44Decrypt(senderPubkeyHex, ciphertext) {
      return nip44Decrypt(ciphertext, keyPair.privateKeyHex, senderPubkeyHex);
    },
  };
}

export async function createNip07Signer(provider: Nip07Provider): Promise<DirectoSigner> {
  const publicKeyHex = (await provider.getPublicKey()).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) {
    throw new Error('NIP-07 extension returned an invalid public key');
  }
  if (!provider.nip44?.encrypt || !provider.nip44?.decrypt) {
    throw new Error('NIP-07 extension does not support NIP-44 v2 encryption (required for private pickup disclosure)');
  }
  const nip44 = provider.nip44;
  return {
    kind: 'nip07',
    publicKeyHex,
    async signEvent(draft) {
      return provider.signEvent({ ...draft, pubkey: publicKeyHex });
    },
    async nip44Encrypt(recipientPubkeyHex, plaintext) {
      return nip44.encrypt(recipientPubkeyHex, plaintext);
    },
    async nip44Decrypt(senderPubkeyHex, ciphertext) {
      return nip44.decrypt(senderPubkeyHex, ciphertext);
    },
  };
}

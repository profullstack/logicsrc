/**
 * End-to-end credential-sharing crypto for LogicSRC team vaults.
 *
 * Trust model (1Password-style): the server only ever stores ciphertext and
 * member public keys. Secret values are encrypted client-side and only decrypt
 * on a device that holds the member's private key.
 *
 * Scheme
 * ------
 * - Each MEMBER has an X25519 identity keypair. The public key is uploaded to
 *   the server; the secret key never leaves the member's machine.
 * - Each VAULT has a symmetric data-encryption key (the DEK, 32 bytes).
 * - Each SECRET VALUE is encrypted with the vault DEK using crypto_secretbox
 *   (XSalsa20-Poly1305) under a fresh random nonce.
 * - The vault DEK is WRAPPED to each member with crypto_box_seal (anonymous
 *   sealed box) against that member's public key. The server stores one wrapped
 *   DEK per member; only that member can open it. The server never sees the DEK.
 *
 * Granting a new member access = an existing member unwraps the DEK with their
 * secret key and re-wraps (seals) it to the new member's public key. The DEK
 * plaintext exists only in memory on an already-authorized member's machine.
 *
 * Post-quantum wrap ("pq1", 2026-12)
 * ----------------------------------
 * X25519 falls to a large quantum computer, and a wrapped DEK is exactly the
 * kind of ciphertext worth recording today to open later. So a member may also
 * hold a POST-QUANTUM keypair: X-Wing (X25519 + ML-KEM-768, FIPS 203), as
 * shipped by libsodium. When the recipient has one, the DEK is wrapped twice:
 *
 *   inner   = crypto_box_seal(DEK, identity X25519 public key)      (as before)
 *   ct, ss  = X-Wing.encapsulate(post-quantum public key)
 *   key     = BLAKE2b-256("logicsrc/wrap/pq1" || ss || ct || pqPublic || identityPublic)
 *   wrapped = "pq1." + base64(ct || nonce || secretbox(inner, nonce, key))
 *
 * Opening it needs BOTH secret keys. The outer layer is what a quantum
 * adversary cannot strip; the inner layer keeps the grant bound to the identity
 * key that teammates pin, so a server that substitutes a post-quantum public
 * key gains nothing. Nothing is weaker than the plain sealed box, which stays
 * readable (and is still written for a recipient with no post-quantum key).
 *
 * The post-quantum secret is 32 independent random bytes. It is deliberately
 * NOT derived from the X25519 secret: the attack this defends against recovers
 * that secret, and anything derived from it would fall with it.
 */

type Sodium = {
  ready: Promise<void>;
  base64_variants: { ORIGINAL: number };
  crypto_secretbox_NONCEBYTES: number;
  crypto_secretbox_KEYBYTES: number;
  from_base64(input: string, variant: number): Uint8Array;
  to_base64(input: Uint8Array, variant: number): string;
  from_string(input: string): Uint8Array;
  to_string(input: Uint8Array): string;
  randombytes_buf(length: number): Uint8Array;
  crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_box_seal(message: Uint8Array, publicKey: Uint8Array): Uint8Array;
  crypto_box_seal_open(ciphertext: Uint8Array, publicKey: Uint8Array, privateKey: Uint8Array): Uint8Array;
  crypto_secretbox_easy(message: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array;
  crypto_secretbox_open_easy(ciphertext: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array;
  crypto_scalarmult_base(privateKey: Uint8Array): Uint8Array;
  crypto_generichash(length: number, message: Uint8Array): Uint8Array;
  crypto_kem_xwing_PUBLICKEYBYTES: number;
  crypto_kem_xwing_SECRETKEYBYTES: number;
  crypto_kem_xwing_CIPHERTEXTBYTES: number;
  crypto_kem_xwing_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_kem_xwing_seed_keypair(seed: Uint8Array): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_kem_xwing_enc(publicKey: Uint8Array): { ciphertext: Uint8Array; sharedSecret: Uint8Array };
  crypto_kem_xwing_dec(ciphertext: Uint8Array, privateKey: Uint8Array): Uint8Array;
};

let sodiumPromise: Promise<Sodium> | undefined;

async function loadSodium(): Promise<Sodium> {
  if (!sodiumPromise) {
    sodiumPromise = (async () => {
      // libsodium-wrappers ships a broken ESM entry (its .mjs imports a sibling
      // libsodium.mjs that isn't published). Load the self-contained CJS build
      // via createRequire so this works under both native ESM and vitest.
      const { createRequire } = await import("node:module");
      const require = createRequire(import.meta.url);
      const mod = require("libsodium-wrappers") as { default?: Sodium } & Sodium;
      const sodium: Sodium = mod.default ?? mod;
      await sodium.ready;
      return sodium;
    })();
  }
  return sodiumPromise;
}

function b64(sodium: Sodium, bytes: Uint8Array): string {
  return sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
}

function unb64(sodium: Sodium, value: string): Uint8Array {
  return sodium.from_base64(value, sodium.base64_variants.ORIGINAL);
}

/** A member identity keypair, base64-encoded for storage/transport. */
export interface IdentityKeyPair {
  publicKey: string;
  secretKey: string;
  /** X-Wing (X25519 + ML-KEM-768) public key. Absent on an identity from before 2026-12. */
  pqPublicKey?: string;
  /** X-Wing secret key (32 bytes). Independent of `secretKey`; never derived from it. */
  pqSecretKey?: string;
}

/** Who a vault key is wrapped to: a bare X25519 public key, or that plus a post-quantum one. */
export type WrapRecipient = string | { publicKey: string; pqPublicKey?: string | null };

/** Marks a wrapped DEK that needs the post-quantum secret key as well. */
export const PQ_WRAP_PREFIX = "pq1.";
const PQ_WRAP_CONTEXT = "logicsrc/wrap/pq1";

/** Thrown when a post-quantum grant meets an identity holding only the X25519 half. */
export class PqKeyMissingError extends Error {
  constructor() {
    super(
      "This vault grant is sealed with post-quantum encryption, and this machine holds only the older half of your identity. " +
        "Copy the full identity from the machine that upgraded: there `logicsrc teams key`, here `logicsrc teams key --import`."
    );
    this.name = "PqKeyMissingError";
  }
}

/** True when a wrapped DEK uses the post-quantum format. */
export function isPqWrapped(wrapped: string): boolean {
  return typeof wrapped === "string" && wrapped.startsWith(PQ_WRAP_PREFIX);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function pqWrapKey(sodium: Sodium, shared: Uint8Array, kemCiphertext: Uint8Array, pqPublic: Uint8Array, identityPublic: Uint8Array): Uint8Array {
  return sodium.crypto_generichash(
    sodium.crypto_secretbox_KEYBYTES,
    concat(sodium.from_string(PQ_WRAP_CONTEXT), shared, kemCiphertext, pqPublic, identityPublic)
  );
}

/** Generate a post-quantum (X-Wing) keypair on its own, to add to an existing identity. */
export async function generatePqKeyPair(): Promise<{ pqPublicKey: string; pqSecretKey: string }> {
  const sodium = await loadSodium();
  const { publicKey, privateKey } = sodium.crypto_kem_xwing_keypair();
  return { pqPublicKey: b64(sodium, publicKey), pqSecretKey: b64(sodium, privateKey) };
}

/** Derive the post-quantum public key for a stored post-quantum secret key. */
export async function pqPublicKeyForSecret(pqSecretKeyB64: string): Promise<string> {
  const sodium = await loadSodium();
  const seed = unb64(sodium, pqSecretKeyB64);
  if (seed.length !== sodium.crypto_kem_xwing_SECRETKEYBYTES) throw new Error("That is not a post-quantum identity secret key (32 bytes).");
  return b64(sodium, sodium.crypto_kem_xwing_seed_keypair(seed).publicKey);
}

/** A single secret value encrypted under a vault DEK. */
export interface SealedValue {
  nonce: string;
  ciphertext: string;
}

/** Generate a fresh identity for a member: an X25519 keypair plus a post-quantum (X-Wing) one. */
export async function generateIdentityKeyPair(): Promise<IdentityKeyPair> {
  const sodium = await loadSodium();
  const { publicKey, privateKey } = sodium.crypto_box_keypair();
  return { publicKey: b64(sodium, publicKey), secretKey: b64(sodium, privateKey), ...(await generatePqKeyPair()) };
}

/** Derive the public key for a stored secret key (used to validate an identity file). */
export async function publicKeyForSecret(secretKeyB64: string): Promise<string> {
  const sodium = await loadSodium();
  return b64(sodium, sodium.crypto_scalarmult_base(unb64(sodium, secretKeyB64)));
}

/** Generate a new random vault data-encryption key (raw bytes, base64). */
export async function generateVaultKey(): Promise<string> {
  const sodium = await loadSodium();
  return b64(sodium, sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES));
}

/**
 * Seal (wrap) a vault DEK to a member. With a post-quantum public key the wrap
 * is the hybrid "pq1" form and needs both of the member's secret keys to open;
 * without one it is the plain X25519 sealed box.
 */
export async function wrapVaultKey(dekB64: string, recipient: WrapRecipient): Promise<string> {
  const sodium = await loadSodium();
  const identityPublicB64 = typeof recipient === "string" ? recipient : recipient.publicKey;
  const pqPublicB64 = typeof recipient === "string" ? null : (recipient.pqPublicKey ?? null);
  const identityPublic = unb64(sodium, identityPublicB64);
  const inner = sodium.crypto_box_seal(unb64(sodium, dekB64), identityPublic);
  if (!pqPublicB64) return b64(sodium, inner);

  const pqPublic = unb64(sodium, pqPublicB64);
  if (pqPublic.length !== sodium.crypto_kem_xwing_PUBLICKEYBYTES) {
    throw new Error("The recipient's post-quantum public key is malformed; refusing to seal to it.");
  }
  const { ciphertext, sharedSecret } = sodium.crypto_kem_xwing_enc(pqPublic);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const outer = sodium.crypto_secretbox_easy(inner, nonce, pqWrapKey(sodium, sharedSecret, ciphertext, pqPublic, identityPublic));
  return PQ_WRAP_PREFIX + b64(sodium, concat(ciphertext, nonce, outer));
}

/** Open a wrapped vault DEK with the member's own keypair (either wrap format). */
export async function unwrapVaultKey(wrappedB64: string, identity: IdentityKeyPair): Promise<string> {
  const sodium = await loadSodium();
  const identityPublic = unb64(sodium, identity.publicKey);
  const identitySecret = unb64(sodium, identity.secretKey);
  let inner: Uint8Array;
  if (isPqWrapped(wrappedB64)) {
    if (!identity.pqSecretKey) throw new PqKeyMissingError();
    const raw = unb64(sodium, wrappedB64.slice(PQ_WRAP_PREFIX.length));
    const ctLen = sodium.crypto_kem_xwing_CIPHERTEXTBYTES;
    const nonceLen = sodium.crypto_secretbox_NONCEBYTES;
    if (raw.length <= ctLen + nonceLen) throw new Error("Malformed post-quantum vault grant.");
    const kemCiphertext = raw.slice(0, ctLen);
    const nonce = raw.slice(ctLen, ctLen + nonceLen);
    const pqSecret = unb64(sodium, identity.pqSecretKey);
    const pqPublic = sodium.crypto_kem_xwing_seed_keypair(pqSecret).publicKey;
    const shared = sodium.crypto_kem_xwing_dec(kemCiphertext, pqSecret);
    inner = sodium.crypto_secretbox_open_easy(raw.slice(ctLen + nonceLen), nonce, pqWrapKey(sodium, shared, kemCiphertext, pqPublic, identityPublic));
  } else {
    inner = unb64(sodium, wrappedB64);
  }
  return b64(sodium, sodium.crypto_box_seal_open(inner, identityPublic, identitySecret));
}

/** Encrypt a raw secret value with the vault DEK. */
export async function encryptValue(value: string, dekB64: string): Promise<SealedValue> {
  const sodium = await loadSodium();
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const ciphertext = sodium.crypto_secretbox_easy(sodium.from_string(value), nonce, unb64(sodium, dekB64));
  return { nonce: b64(sodium, nonce), ciphertext: b64(sodium, ciphertext) };
}

/** Decrypt a sealed secret value with the vault DEK. */
export async function decryptValue(sealed: SealedValue, dekB64: string): Promise<string> {
  const sodium = await loadSodium();
  const plain = sodium.crypto_secretbox_open_easy(
    unb64(sodium, sealed.ciphertext),
    unb64(sodium, sealed.nonce),
    unb64(sodium, dekB64)
  );
  return sodium.to_string(plain);
}

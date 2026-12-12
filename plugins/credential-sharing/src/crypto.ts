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
 * Post-quantum wrap ("pq2", ML-KEM-1024, 2026-12-06)
 * ---------------------------------------------------
 * X25519 falls to a large quantum computer, and a wrapped DEK is exactly the
 * kind of ciphertext worth recording today to open later. So a member also
 * holds a POST-QUANTUM keypair: ML-KEM-1024 (FIPS 203, NIST security category
 * 5, the parameter set CNSA 2.0 names for key establishment). When the
 * recipient has one, the DEK is wrapped twice:
 *
 *   inner   = crypto_box_seal(DEK, identity X25519 public key)      (as before)
 *   ct, ss  = ML-KEM-1024.encapsulate(post-quantum public key)
 *   key     = BLAKE2b-256("logicsrc/wrap/pq2" || ss || ct || pqPublic || identityPublic)
 *   wrapped = "pq2." + base64(ct || nonce || secretbox(inner, nonce, key))
 *
 * Opening it needs BOTH secret keys, so it is a hybrid: it holds as long as
 * EITHER X25519 or ML-KEM-1024 does. The outer layer is what a quantum
 * adversary cannot strip; the inner layer keeps the grant bound to the identity
 * key that teammates pin, so a server that substitutes a post-quantum public
 * key gains nothing. Nothing is weaker than the plain sealed box, which stays
 * readable (and is still written for a recipient with no post-quantum key).
 *
 * The post-quantum secret is stored as the 64-byte ML-KEM seed (d || z) and is
 * 64 independent random bytes. It is deliberately NOT derived from the X25519
 * secret: the attack this defends against recovers that secret, and anything
 * derived from it would fall with it.
 *
 * Legacy "pq1" (2026-12-04 to 12-06): the same construction with X-Wing
 * (X25519 + ML-KEM-768, category 3) as the KEM and context "logicsrc/wrap/pq1",
 * a 32-byte seed and a 1216-byte public key. It is still READ, and still written
 * to a recipient whose registered post-quantum key is an X-Wing one (better
 * than the plain box) until their client upgrades. An upgraded identity keeps
 * the X-Wing seed as `legacyPqSecretKey` so its pq1 grants keep opening while
 * they are re-sealed as pq2.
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

import { PqDowngradeError, pqLevelName, pqPinStore, sealFloor, unwrapFloor, type PqLevel } from "./pq-policy.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";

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
  /**
   * Post-quantum public key: ML-KEM-1024 (1568 bytes), or X-Wing (1216 bytes) on
   * an identity made 2026-12-04..06 that has not upgraded yet. Absent before that.
   */
  pqPublicKey?: string;
  /** Its secret: the 64-byte ML-KEM-1024 seed (or 32-byte X-Wing seed). Never derived from `secretKey`. */
  pqSecretKey?: string;
  /** The X-Wing seed an upgraded identity keeps, to open grants still in the pq1 wrap. */
  legacyPqSecretKey?: string;
}

/** Who a vault key is wrapped to: a bare X25519 public key, or that plus a post-quantum one. */
export type WrapRecipient = string | { publicKey: string; pqPublicKey?: string | null };

/** Marks a wrapped DEK in the current post-quantum (ML-KEM-1024) wrap. */
export const PQ_WRAP_PREFIX = "pq2.";
/** The 2026-12-04 X-Wing (ML-KEM-768) wrap: read, and written only to a recipient still holding an X-Wing key. */
export const PQ_WRAP_PREFIX_LEGACY = "pq1.";
const PQ_WRAP_CONTEXT = "logicsrc/wrap/pq2";
const PQ_WRAP_CONTEXT_LEGACY = "logicsrc/wrap/pq1";
/** The post-quantum KEM new identities and grants use. */
export const PQ_KEM = "ML-KEM-1024";

const MLKEM1024_SEED_BYTES = 64;
const MLKEM1024_PUBLIC_KEY_BYTES = 1568;
const MLKEM1024_CIPHERTEXT_BYTES = 1568;
const XWING_SEED_BYTES = 32;
const XWING_PUBLIC_KEY_BYTES = 1216;

/** Which KEM a post-quantum public or secret key belongs to, by its length. */
export type PqKeyKind = "mlkem1024" | "xwing";

function kindOfPublic(bytes: Uint8Array): PqKeyKind | null {
  if (bytes.length === MLKEM1024_PUBLIC_KEY_BYTES) return "mlkem1024";
  if (bytes.length === XWING_PUBLIC_KEY_BYTES) return "xwing";
  return null;
}

function kindOfSecret(bytes: Uint8Array): PqKeyKind | null {
  if (bytes.length === MLKEM1024_SEED_BYTES) return "mlkem1024";
  if (bytes.length === XWING_SEED_BYTES) return "xwing";
  return null;
}

/** The KEM of a base64 post-quantum public key (null when it is neither). */
export function pqPublicKeyKind(publicKeyB64: string | null | undefined): PqKeyKind | null {
  if (!publicKeyB64) return null;
  return kindOfPublic(Buffer.from(publicKeyB64, "base64"));
}

/** The KEM of a base64 post-quantum secret key (null when it is neither). */
export function pqSecretKeyKind(secretKeyB64: string | null | undefined): PqKeyKind | null {
  if (!secretKeyB64) return null;
  return kindOfSecret(Buffer.from(secretKeyB64, "base64"));
}

// keygen from a seed is deterministic and costs a few ms; a re-seal opens hundreds.
const mlkemSecretCache = new Map<string, { publicKey: Uint8Array; secretKey: Uint8Array }>();
function mlkemFromSeed(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const id = Buffer.from(seed).toString("base64");
  let kp = mlkemSecretCache.get(id);
  if (!kp) {
    kp = ml_kem1024.keygen(seed);
    if (mlkemSecretCache.size > 64) mlkemSecretCache.clear();
    mlkemSecretCache.set(id, kp);
  }
  return kp;
}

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

/** True when a wrapped DEK uses either post-quantum format (pq2, or the legacy pq1). */
export function isPqWrapped(wrapped: string): boolean {
  return typeof wrapped === "string" && (wrapped.startsWith(PQ_WRAP_PREFIX) || wrapped.startsWith(PQ_WRAP_PREFIX_LEGACY));
}

/** True when a wrapped DEK is in the current ML-KEM-1024 wrap. */
export function isCurrentPqWrap(wrapped: string): boolean {
  return typeof wrapped === "string" && wrapped.startsWith(PQ_WRAP_PREFIX);
}

/** 2 = ML-KEM-1024 hybrid, 1 = legacy X-Wing hybrid, 0 = plain X25519 sealed box. */
export function pqWrapVersion(wrapped: string): 0 | 1 | 2 {
  if (isCurrentPqWrap(wrapped)) return 2;
  return typeof wrapped === "string" && wrapped.startsWith(PQ_WRAP_PREFIX_LEGACY) ? 1 : 0;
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

function pqWrapKey(sodium: Sodium, context: string, shared: Uint8Array, kemCiphertext: Uint8Array, pqPublic: Uint8Array, identityPublic: Uint8Array): Uint8Array {
  return sodium.crypto_generichash(
    sodium.crypto_secretbox_KEYBYTES,
    concat(sodium.from_string(context), shared, kemCiphertext, pqPublic, identityPublic)
  );
}

/** Generate a post-quantum (ML-KEM-1024) keypair on its own, to add to an identity. */
export async function generatePqKeyPair(): Promise<{ pqPublicKey: string; pqSecretKey: string }> {
  const sodium = await loadSodium();
  const seed = sodium.randombytes_buf(MLKEM1024_SEED_BYTES);
  return { pqPublicKey: b64(sodium, mlkemFromSeed(seed).publicKey), pqSecretKey: b64(sodium, seed) };
}

/** Derive the post-quantum public key for a stored post-quantum secret key (ML-KEM-1024 or legacy X-Wing). */
export async function pqPublicKeyForSecret(pqSecretKeyB64: string): Promise<string> {
  const sodium = await loadSodium();
  const seed = unb64(sodium, pqSecretKeyB64);
  const kind = kindOfSecret(seed);
  if (kind === "mlkem1024") return b64(sodium, mlkemFromSeed(seed).publicKey);
  if (kind === "xwing") return b64(sodium, sodium.crypto_kem_xwing_seed_keypair(seed).publicKey);
  throw new Error("That is not a post-quantum identity secret key (64 bytes, or 32 for the older X-Wing key).");
}

/** True when an identity's post-quantum key is the older X-Wing (ML-KEM-768) one, or it has none. */
export function needsPqUpgrade(keys: Pick<IdentityKeyPair, "pqSecretKey">): boolean {
  return pqSecretKeyKind(keys.pqSecretKey) !== "mlkem1024";
}

/**
 * Move an identity to an ML-KEM-1024 post-quantum key. An X-Wing seed it held
 * is kept as `legacyPqSecretKey`, so grants still in the pq1 wrap keep opening.
 * Returns the identity unchanged when it already has an ML-KEM-1024 key.
 */
export async function upgradePqKeys(keys: IdentityKeyPair): Promise<IdentityKeyPair> {
  if (!needsPqUpgrade(keys)) return keys;
  const legacy = pqSecretKeyKind(keys.pqSecretKey) === "xwing" ? keys.pqSecretKey : keys.legacyPqSecretKey;
  return { ...keys, ...(await generatePqKeyPair()), ...(legacy ? { legacyPqSecretKey: legacy } : {}) };
}

/** The X-Wing public keys an identity can open pq1 grants for (its current key if X-Wing, and its legacy one). */
export async function xwingPublicKeysOf(keys: IdentityKeyPair): Promise<string[]> {
  const out: string[] = [];
  for (const sk of [keys.pqSecretKey, keys.legacyPqSecretKey]) {
    if (sk && pqSecretKeyKind(sk) === "xwing") out.push(await pqPublicKeyForSecret(sk));
  }
  return out;
}

/** A single secret value encrypted under a vault DEK. */
export interface SealedValue {
  nonce: string;
  ciphertext: string;
}

/** Generate a fresh identity for a member: an X25519 keypair plus a post-quantum (ML-KEM-1024) one. */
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
 * Seal (wrap) a vault DEK to a member. With an ML-KEM-1024 public key the wrap
 * is the hybrid "pq2" form (with a legacy X-Wing key, "pq1") and needs both of
 * the member's secret keys to open; without one it is the plain X25519 sealed box.
 */
export async function wrapVaultKey(dekB64: string, recipient: WrapRecipient): Promise<string> {
  const sodium = await loadSodium();
  const identityPublicB64 = typeof recipient === "string" ? recipient : recipient.publicKey;
  const pqPublicB64 = typeof recipient === "string" ? null : (recipient.pqPublicKey ?? null);
  const identityPublic = unb64(sodium, identityPublicB64);
  const pqPublic = pqPublicB64 ? unb64(sodium, pqPublicB64) : null;
  const kind = pqPublic ? kindOfPublic(pqPublic) : null;
  if (pqPublic && !kind) throw new Error("The recipient's post-quantum public key is malformed; refusing to seal to it.");
  // The floor is local policy (LOGICSRC_PQ_MIN, or a pin from an earlier seal to
  // this identity), never the key just offered: see pq-policy.ts.
  const level: PqLevel = kind === "mlkem1024" ? 2 : kind === "xwing" ? 1 : 0;
  const floor = sealFloor(identityPublicB64);
  if (level < floor) {
    throw new PqDowngradeError(
      `Refusing to seal a vault grant with ${pqLevelName(level)}: this identity (${identityPublicB64.slice(0, 12)}...) is pinned at ${pqLevelName(floor)} on this machine. ` +
        "The key the server offered is weaker than one already seen for it, which is a downgrade. If the member really re-made their identity without a post-quantum key, have them run `logicsrc teams pq-upgrade`; " +
        "to forget the pin on purpose, delete its entry from pq-pins.json in the logicsrc config folder."
    );
  }
  const inner = sodium.crypto_box_seal(unb64(sodium, dekB64), identityPublic);
  if (!pqPublic) return b64(sodium, inner);

  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  let wrapped: string;
  if (kind === "mlkem1024") {
    const { cipherText, sharedSecret } = ml_kem1024.encapsulate(pqPublic);
    const outer = sodium.crypto_secretbox_easy(inner, nonce, pqWrapKey(sodium, PQ_WRAP_CONTEXT, sharedSecret, cipherText, pqPublic, identityPublic));
    wrapped = PQ_WRAP_PREFIX + b64(sodium, concat(cipherText, nonce, outer));
  } else {
    const { ciphertext, sharedSecret } = sodium.crypto_kem_xwing_enc(pqPublic);
    const outer = sodium.crypto_secretbox_easy(inner, nonce, pqWrapKey(sodium, PQ_WRAP_CONTEXT_LEGACY, sharedSecret, ciphertext, pqPublic, identityPublic));
    wrapped = PQ_WRAP_PREFIX_LEGACY + b64(sodium, concat(ciphertext, nonce, outer));
  }
  pqPinStore().raise(identityPublicB64, level);
  return wrapped;
}

/**
 * Open a wrapped vault DEK with the member's own keypair (any wrap format at or
 * above the local post-quantum floor). `enforcePqFloor: false` is only for the
 * server's identity challenge, which is a plain sealed box by design.
 */
export async function unwrapVaultKey(wrappedB64: string, identity: IdentityKeyPair, options: { enforcePqFloor?: boolean } = {}): Promise<string> {
  const sodium = await loadSodium();
  const identityPublic = unb64(sodium, identity.publicKey);
  const identitySecret = unb64(sodium, identity.secretKey);
  const nonceLen = sodium.crypto_secretbox_NONCEBYTES;
  let inner: Uint8Array;
  const version = pqWrapVersion(wrappedB64);
  const floor = options.enforcePqFloor === false ? 0 : unwrapFloor(identity.publicKey);
  if (version < floor) {
    throw new PqDowngradeError(
      `Refusing to open a vault grant sealed with ${pqLevelName(version)}: this identity's grants are pinned at ${pqLevelName(floor)} on this machine. ` +
        "Either the member who granted it runs an old logicsrc (ask them to update and re-grant), or the grant was downgraded. " +
        "To accept it on purpose, delete the \"self:\" entry for this identity from pq-pins.json in the logicsrc config folder."
    );
  }
  if (version === 2) {
    const seed = identity.pqSecretKey && pqSecretKeyKind(identity.pqSecretKey) === "mlkem1024" ? unb64(sodium, identity.pqSecretKey) : null;
    if (!seed) throw new PqKeyMissingError();
    const raw = unb64(sodium, wrappedB64.slice(PQ_WRAP_PREFIX.length));
    const ctLen = MLKEM1024_CIPHERTEXT_BYTES;
    if (raw.length <= ctLen + nonceLen) throw new Error("Malformed post-quantum vault grant.");
    const kemCiphertext = raw.slice(0, ctLen);
    const nonce = raw.slice(ctLen, ctLen + nonceLen);
    const kp = mlkemFromSeed(seed);
    const shared = ml_kem1024.decapsulate(kemCiphertext, kp.secretKey);
    inner = sodium.crypto_secretbox_open_easy(raw.slice(ctLen + nonceLen), nonce, pqWrapKey(sodium, PQ_WRAP_CONTEXT, shared, kemCiphertext, kp.publicKey, identityPublic));
  } else if (version === 1) {
    const xwing = [identity.pqSecretKey, identity.legacyPqSecretKey].find((k) => k && pqSecretKeyKind(k) === "xwing");
    if (!xwing) throw new PqKeyMissingError();
    const raw = unb64(sodium, wrappedB64.slice(PQ_WRAP_PREFIX_LEGACY.length));
    const ctLen = sodium.crypto_kem_xwing_CIPHERTEXTBYTES;
    if (raw.length <= ctLen + nonceLen) throw new Error("Malformed post-quantum vault grant.");
    const kemCiphertext = raw.slice(0, ctLen);
    const nonce = raw.slice(ctLen, ctLen + nonceLen);
    const pqSecret = unb64(sodium, xwing);
    const pqPublic = sodium.crypto_kem_xwing_seed_keypair(pqSecret).publicKey;
    const shared = sodium.crypto_kem_xwing_dec(kemCiphertext, pqSecret);
    inner = sodium.crypto_secretbox_open_easy(raw.slice(ctLen + nonceLen), nonce, pqWrapKey(sodium, PQ_WRAP_CONTEXT_LEGACY, shared, kemCiphertext, pqPublic, identityPublic));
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

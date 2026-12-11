/**
 * Email recovery (opt-in, paid): a way back into a personal vault after the
 * master password AND the offline recovery key are gone, through the account's
 * mailbox.
 *
 * The client generates a random escrow key E and encrypts the user key K under
 * it. E is then split into two XOR shares:
 *
 *   S  random 32 bytes             held by the server, encrypted under its escrow key
 *   U  E XOR S                     mailed to the account once, as a recovery code; never stored
 *
 * Neither share alone says anything about E (each is uniformly random on its
 * own), so neither the database, nor the database plus the server's env, nor
 * the enrollment email alone opens the vault. Recovering needs U (the user's
 * mailbox, from enrollment) and S, which the server releases only against a
 * fresh one-time code mailed at recovery time.
 *
 * The server sees U in transit once, at enrollment, to put it in the email. A
 * live server compromise at that moment, or an attacker holding both the
 * mailbox and a live server, can recover the vault; that is the trade this
 * feature makes, and why it is opt-in. See docs/opencreds/security.md.
 */

import { decryptItem } from "./items.js";
import { emailEscrowLabel } from "./kdf.js";
import { aesGcmDecrypt, aesGcmEncrypt, fromBase64, KEY_BYTES, randomBytes, sha256, toBase64, utf8Encode } from "./primitives.js";
import type { VaultStore } from "./store.js";
import type { Envelope, VaultMeta } from "./types.js";
import { assertProfile, resetRecoveryKey, rewrapUserKey } from "./vault-key.js";

/** Crockford base32, the same alphabet as the offline recovery key. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** U is 256 bits; 55 characters carry 275, the last 19 always zero, so the groups come out even. */
export const RECOVERY_CODE_DATA_CHARS = 55;
/** One trailing group of five is a 25-bit checksum, so a typo is caught before anything is spent. */
export const RECOVERY_CODE_CHECK_CHARS = 5;
export const RECOVERY_CODE_CHARS = RECOVERY_CODE_DATA_CHARS + RECOVERY_CODE_CHECK_CHARS;
/** Domain separation for the checksum hash; the server renders codes with the same rule. */
export const RECOVERY_CODE_CHECK_PREFIX = "opencreds:email-recovery-code:v1";

/** Something went wrong in a way the person can act on. */
export class EmailRecoveryError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly checkoutUrl?: string,
  ) {
    super(message);
  }
}

/** The recovery code decrypted nothing: it is not the code for this enrollment. */
export class RecoveryCodeMismatchError extends EmailRecoveryError {
  constructor() {
    super(
      "That recovery code doesn't match this vault's email recovery. Use the code from the most recent " +
        "\"vault email-recovery code\" email; an older one stops working when recovery is re-enabled.",
      undefined,
      "recovery_code_mismatch",
    );
  }
}

/** What the client sends to enroll. U (`userShare`) is mailed by the server and never stored. */
export interface EscrowEnrollment {
  escrowBlob: string;
  escrowIv: string;
  serverShare: string;
  userShare: string;
  vaultCreatedAt: string;
  /**
   * Assisted recovery (opt-in): ask the server to keep U too, sealed, and to release it
   * after the one-time code plus a passkey or CoinPay sign-in. Custodial: the server then
   * holds everything that opens the vault.
   */
  assisted?: boolean;
}

/** What the server releases on a successful claim. */
export interface EscrowMaterial {
  escrowBlob: string;
  escrowIv: string;
  serverShare: string;
  vaultCreatedAt: string;
  /** Only on an assisted claim (a confirmed step-up): U, base64. */
  userShare?: string;
}

export interface EmailRecoveryStatus {
  enrolled: boolean;
  enrolledAt: string | null;
  /** Masked, e.g. a***@example.com. */
  email: string | null;
  purchased: boolean;
  priceUsd: number;
  /** Assisted recovery is on: no enrollment-email code needed, a browser confirmation instead. */
  assisted?: boolean;
  /** What the account can confirm with. */
  stepupMethods?: { passkey: boolean; coinpay: boolean };
}

/** A browser confirmation of an assisted recovery. */
export interface RecoveryStepup {
  id: string;
  url: string;
  /** Seconds until the link dies. */
  expiresIn: number;
}

/** The account's email-recovery endpoints. The logicsrc CLI provides one. */
export interface EmailRecoveryClient {
  label: string;
  status(): Promise<EmailRecoveryStatus>;
  checkout(): Promise<{ url: string; priceUsd: number }>;
  /** Throws EmailRecoveryError with status 402 and a checkoutUrl when not purchased. */
  enroll(payload: EscrowEnrollment): Promise<{ enrolled: boolean; email: string }>;
  start(): Promise<{ sent: boolean; email?: string }>;
  /** With `stepupId` (assisted recovery) the material carries U as well. */
  claim(code: string, stepupId?: string): Promise<EscrowMaterial>;
  /** Assisted recovery: open a confirmation and read its status. Absent on a client that cannot. */
  stepup?(): Promise<RecoveryStepup>;
  stepupStatus?(id: string): Promise<{ status: string; method?: string | null }>;
  disable(): Promise<{ disabled: boolean }>;
}

// ------------------------------------------------------------- shares ---

export function xorBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length !== b.length) throw new Error("XOR shares must be the same length");
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i]!;
  return out;
}

/** Split E into a random server share S and the user share U = E XOR S. */
export function splitEscrowKey(escrowKey: Uint8Array): { serverShare: Uint8Array; userShare: Uint8Array } {
  if (escrowKey.length !== KEY_BYTES) throw new Error(`The escrow key must be ${KEY_BYTES} bytes`);
  const serverShare = randomBytes(KEY_BYTES);
  return { serverShare, userShare: xorBytes(escrowKey, serverShare) };
}

/** E = S XOR U. */
export function combineEscrowKey(serverShare: Uint8Array, userShare: Uint8Array): Uint8Array {
  if (serverShare.length !== KEY_BYTES || userShare.length !== KEY_BYTES) {
    throw new Error(`Both escrow shares must be ${KEY_BYTES} bytes`);
  }
  return xorBytes(serverShare, userShare);
}

/** Overwrite key material that is no longer needed. Best effort: JS gives no stronger guarantee. */
export function wipe(...buffers: Array<Uint8Array | undefined>): void {
  for (const b of buffers) b?.fill(0);
}

// --------------------------------------------------------------- escrow ---

/** AAD binds the escrow copy to its purpose and to one vault (createdAt survives password changes). */
export function escrowAad(namespace: string, vaultCreatedAt: string): Uint8Array {
  return utf8Encode(`${emailEscrowLabel(namespace)}|${vaultCreatedAt}`);
}

/** Encrypt the user key under a fresh random escrow key E. */
export async function sealEscrow(
  userKey: Uint8Array,
  meta: VaultMeta,
): Promise<{ escrowKey: Uint8Array; escrowBlob: string; escrowIv: string }> {
  assertProfile(meta, ["user"]);
  if (!meta.createdAt) throw new Error("This vault has no createdAt; it cannot be enrolled in email recovery");
  const escrowKey = randomBytes(KEY_BYTES);
  const { iv, ciphertext } = await aesGcmEncrypt(escrowKey, userKey, escrowAad(meta.namespace, meta.createdAt));
  return { escrowKey, escrowBlob: toBase64(ciphertext), escrowIv: toBase64(iv) };
}

/** Decrypt the user key with E. A wrong E (a wrong U) fails the GCM tag: {@link RecoveryCodeMismatchError}. */
export async function openEscrow(
  escrowKey: Uint8Array,
  material: Pick<EscrowMaterial, "escrowBlob" | "escrowIv" | "vaultCreatedAt">,
  namespace: string,
): Promise<Uint8Array> {
  try {
    return await aesGcmDecrypt(
      escrowKey,
      fromBase64(material.escrowIv),
      fromBase64(material.escrowBlob),
      escrowAad(namespace, material.vaultCreatedAt),
    );
  } catch {
    throw new RecoveryCodeMismatchError();
  }
}

/**
 * Everything enrollment sends, plus a `wipe` that zeroes E, S and U. The
 * payload's base64 strings cannot be zeroed; they live only until the request
 * is sent.
 */
export async function prepareEnrollment(
  meta: VaultMeta,
  userKey: Uint8Array,
): Promise<{ payload: EscrowEnrollment; wipe: () => void }> {
  const { escrowKey, escrowBlob, escrowIv } = await sealEscrow(userKey, meta);
  const { serverShare, userShare } = splitEscrowKey(escrowKey);
  return {
    payload: {
      escrowBlob,
      escrowIv,
      serverShare: toBase64(serverShare),
      userShare: toBase64(userShare),
      vaultCreatedAt: meta.createdAt!,
    },
    wipe: () => wipe(escrowKey, serverShare, userShare),
  };
}

/** Enroll (or re-enroll) this vault. The server mails U and keeps S; a prior enrollment stops working. */
export async function enrollEmailRecovery(
  client: EmailRecoveryClient,
  meta: VaultMeta,
  userKey: Uint8Array,
  opts: { assisted?: boolean } = {},
): Promise<{ enrolled: boolean; email: string; assisted?: boolean }> {
  const prepared = await prepareEnrollment(meta, userKey);
  if (opts.assisted) prepared.payload.assisted = true;
  try {
    return await client.enroll(prepared.payload);
  } finally {
    prepared.wipe();
    prepared.payload.userShare = "";
    prepared.payload.serverShare = "";
  }
}

// -------------------------------------------------------- recovery code ---

function encodeBits(bytes: Uint8Array, chars: number): string {
  let out = "";
  for (let i = 0; i < chars; i++) {
    let v = 0;
    for (let b = 0; b < 5; b++) {
      const bit = i * 5 + b;
      const byte = bit >> 3;
      v = (v << 1) | (byte < bytes.length ? (bytes[byte]! >> (7 - (bit & 7))) & 1 : 0);
    }
    out += ALPHABET[v];
  }
  return out;
}

/** Decode `text` into `length` bytes; `padOk` is false when a bit past them is set. */
function decodeBits(text: string, length: number): { bytes: Uint8Array; padOk: boolean } {
  const bytes = new Uint8Array(length);
  let padOk = true;
  for (let i = 0; i < text.length; i++) {
    const v = ALPHABET.indexOf(text[i]!);
    if (v < 0) throw new EmailRecoveryError(`Invalid character in recovery code: ${text[i]}`, undefined, "recovery_code_invalid");
    for (let b = 0; b < 5; b++) {
      const bit = i * 5 + b;
      const set = (v >> (4 - b)) & 1;
      const byte = bit >> 3;
      if (byte < length) bytes[byte] = (bytes[byte] ?? 0) | (set << (7 - (bit & 7)));
      else if (set) padOk = false;
    }
  }
  return { bytes, padOk };
}

async function checkGroup(userShare: Uint8Array): Promise<string> {
  const digest = await sha256(new Uint8Array([...utf8Encode(RECOVERY_CODE_CHECK_PREFIX), ...userShare]));
  return encodeBits(digest, RECOVERY_CODE_CHECK_CHARS);
}

/**
 * Render U for the enrollment email: 11 groups of data and one check group,
 * twelve groups of five in all.
 */
export async function formatRecoveryCode(userShare: Uint8Array): Promise<string> {
  if (userShare.length !== KEY_BYTES) throw new Error(`The user share must be ${KEY_BYTES} bytes`);
  const text = encodeBits(userShare, RECOVERY_CODE_DATA_CHARS) + (await checkGroup(userShare));
  return (text.match(/.{1,5}/g) ?? []).join("-");
}

/**
 * Parse a recovery code back into U, tolerating case, spaces and dashes and
 * Crockford's confusables. A typo fails the check group here, before the
 * one-time code is asked for or spent.
 */
export async function parseRecoveryCode(input: string): Promise<Uint8Array> {
  const clean = String(input || "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (clean.length !== RECOVERY_CODE_CHARS) {
    throw new EmailRecoveryError(
      `That recovery code has ${clean.length} characters; it should have ${RECOVERY_CODE_CHARS} (12 groups of 5). ` +
        "Copy it again from the enrollment email.",
      undefined,
      "recovery_code_invalid",
    );
  }
  const { bytes, padOk } = decodeBits(clean.slice(0, RECOVERY_CODE_DATA_CHARS), KEY_BYTES);
  const check = clean.slice(RECOVERY_CODE_DATA_CHARS);
  if (!padOk || check !== (await checkGroup(bytes))) {
    wipe(bytes);
    throw new EmailRecoveryError(
      "That recovery code has a typo (its last group, the check group, does not match). Copy it again from the enrollment email.",
      undefined,
      "recovery_code_typo",
    );
  }
  return bytes;
}

// ------------------------------------------------------------- recovery ---

/**
 * K from the server's material and the user's code. Checks the material is for
 * this vault, and that K actually opens an item when there is one to try.
 */
export async function recoverUserKeyByEmail(input: {
  meta: VaultMeta;
  material: EscrowMaterial;
  userShare: Uint8Array;
  envelopes?: Envelope[];
}): Promise<Uint8Array> {
  const { meta, material, userShare } = input;
  assertProfile(meta, ["user"]);
  if (material.vaultCreatedAt !== meta.createdAt) {
    throw new EmailRecoveryError(
      `Email recovery was enrolled for a different vault (created ${material.vaultCreatedAt}); this one was created ${meta.createdAt ?? "?"}.`,
      undefined,
      "vault_mismatch",
    );
  }
  const serverShare = fromBase64(material.serverShare);
  const escrowKey = combineEscrowKey(serverShare, userShare);
  try {
    const userKey = await openEscrow(escrowKey, material, meta.namespace);
    const probe = input.envelopes?.[0];
    if (probe) {
      try {
        await decryptItem(userKey, probe, meta.namespace);
      } catch {
        wipe(userKey);
        throw new EmailRecoveryError(
          "The escrowed key does not open this vault's items. Nothing was changed.",
          undefined,
          "escrow_stale",
        );
      }
    }
    return userKey;
  } finally {
    wipe(serverShare, escrowKey);
  }
}

export interface EmailRecoveryPrompts {
  /** The recovery code from the enrollment email. */
  recoveryCode(): Promise<string>;
  /** The 8-digit one-time code mailed by `start`. */
  oneTimeCode(email: string | undefined): Promise<string>;
  /** The new master password, already confirmed. */
  newPassword(): Promise<string>;
  /** Test seam for the wait between confirmation checks. */
  sleep?(ms: number): Promise<void>;
}

/** The server allows five tries per emailed code; a mistyped one is asked for again instead of ending the recovery. */
const CLAIM_TRIES = 5;
async function claimWithRetry<T>(ask: () => Promise<string>, claim: (code: string) => Promise<T>, say: (line: string) => void): Promise<T> {
  for (let left = CLAIM_TRIES - 1; ; left -= 1) {
    const code = (await ask()).replace(/\s+/g, "");
    try {
      return await claim(code);
    } catch (e) {
      // An empty entry stops here: that is a closed stdin, or someone giving up.
      if (!(e instanceof EmailRecoveryError) || e.code !== "wrong_code" || !code || left <= 0) throw e;
      say(e.message);
    }
  }
}

/**
 * The vault's user key through email recovery, by whichever second proof the
 * account uses. Nothing on disk changes here.
 *
 * - Assisted recovery on: a link to confirm in a browser (passkey or CoinPay),
 *   then the emailed one-time code. No enrollment-email code is asked for.
 * - Otherwise: the recovery code from the enrollment email (checked first, so a
 *   typo costs nothing), then the emailed one-time code.
 */
export async function obtainUserKeyByEmail(opts: {
  store: VaultStore;
  meta: VaultMeta;
  client: EmailRecoveryClient;
  prompts: Pick<EmailRecoveryPrompts, "recoveryCode" | "oneTimeCode" | "sleep">;
  say?: (line: string) => void;
}): Promise<{ userKey: Uint8Array; assisted: boolean }> {
  const { store, meta, client, prompts } = opts;
  const say = opts.say ?? (() => {});
  const status = await client.status().catch(() => undefined);

  if (status?.assisted && client.stepup && client.stepupStatus) {
    const stepup = await client.stepup();
    say("Confirm this recovery in a browser, with your passkey or your CoinPay account:");
    say(`\n  ${stepup.url}\n`);
    say(`Waiting for the confirmation (the link works for ${Math.max(1, Math.round(stepup.expiresIn / 60))} minutes)...`);
    const sleep = prompts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + stepup.expiresIn * 1000;
    for (;;) {
      const s = await client.stepupStatus(stepup.id);
      if (s.status === "approved") break;
      if (s.status !== "pending" || Date.now() > deadline) {
        throw new EmailRecoveryError("The confirmation link expired before it was confirmed. Run this again.", undefined, "stepup_expired");
      }
      await sleep(2000);
    }
    say("Confirmed.");
    const started = await client.start();
    say(`A one-time code was emailed to ${started.email ?? "your account email"}. It expires in 15 minutes.`);
    const material = await claimWithRetry(() => prompts.oneTimeCode(started.email), (code) => client.claim(code, stepup.id), say);
    if (!material.userShare) {
      throw new EmailRecoveryError("The account did not release the recovery key. Run this again.", undefined, "stepup_required");
    }
    const userShare = fromBase64(material.userShare);
    material.userShare = "";
    try {
      return { userKey: await recoverUserKeyByEmail({ meta, material, userShare, envelopes: store.listEnvelopes() }), assisted: true };
    } finally {
      wipe(userShare);
    }
  }

  say('This needs the recovery code from your newest "Your LogicSRC vault email-recovery code" email.');
  const userShare = await parseRecoveryCode(await prompts.recoveryCode());
  try {
    const started = await client.start();
    say(`A one-time code was emailed to ${started.email ?? "your account email"}. It expires in 15 minutes.`);
    const material = await claimWithRetry(() => prompts.oneTimeCode(started.email), (code) => client.claim(code), say);
    return { userKey: await recoverUserKeyByEmail({ meta, material, userShare, envelopes: store.listEnvelopes() }), assisted: false };
  } finally {
    wipe(userShare);
  }
}

export interface EmailRecoveryResult {
  meta: VaultMeta;
  userKey: Uint8Array;
  /** The new offline recovery key, to print once. */
  recoveryKey: string;
  reenrolled: boolean;
  /** Assisted recovery was on, and stays on after the re-arm. */
  assisted?: boolean;
  reenrolledEmail?: string;
  reenrollError?: string;
}

/**
 * The whole `recover --email` flow over a store and a client.
 *
 * Order matters: the recovery code is checked (checksum) before a one-time code
 * is requested, so a typo costs nothing; the one-time code is spent on claim;
 * nothing on disk changes until K is proven. After the new password is set,
 * email recovery is re-armed with fresh shares, so the code just used is dead.
 */
export async function runEmailRecovery(opts: {
  store: VaultStore;
  client: EmailRecoveryClient;
  prompts: EmailRecoveryPrompts;
  say?: (line: string) => void;
}): Promise<EmailRecoveryResult> {
  const { store, client, prompts } = opts;
  const say = opts.say ?? (() => {});
  const meta = store.readMeta();
  if (!meta) throw new EmailRecoveryError(`No vault at ${store.baseDir}`, undefined, "no_vault");
  assertProfile(meta, ["user"]);

  const { userKey, assisted } = await obtainUserKeyByEmail({ store, meta, client, prompts, say });

  const password = await prompts.newPassword();
  if (!password) throw new EmailRecoveryError("A master password is required", undefined, "no_password");
  const rewrapped = await rewrapUserKey(meta, userKey, password);
  const reset = await resetRecoveryKey(rewrapped, userKey);
  store.writeMeta(reset.meta);

  const result: EmailRecoveryResult = { meta: reset.meta, userKey, recoveryKey: reset.recoveryKey, reenrolled: false, assisted };
  try {
    const enrolled = await enrollEmailRecovery(client, reset.meta, userKey, { assisted });
    result.reenrolled = Boolean(enrolled.enrolled);
    result.reenrolledEmail = enrolled.email;
  } catch (err) {
    result.reenrollError = (err as Error).message;
  }
  return result;
}

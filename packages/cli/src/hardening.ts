import { chmodSync, copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  TeamApiError,
  checkAndPinKey,
  decryptValue,
  encryptValue,
  envApiKey,
  envIdentityKey,
  keyIdentityPath,
  fingerprintValue,
  fingerprintsEqual,
  generateIdentityKeyPair,
  identityPath,
  isCurrentPqWrap,
  isPqWrapped,
  needsPqUpgrade,
  pqWrapVersion,
  upgradePqKeys,
  xwingPublicKeysOf,
  keyFingerprint,
  planVaultRekey,
  pqPublicKeyForSecret,
  publicKeyForSecret,
  readIdentity,
  repinKey,
  resolveApiUrl,
  saveIdentity,
  unwrapVaultKey,
  wrapVaultKey,
  raiseSelfPin,
  type IdentityKeyPair,
  type RemoteVault,
  type TeamClient
} from "@logicsrc/plugin-credential-sharing";
import { authedClient, exportIdentitySecret, parseIdentitySecret, splitVaultName, vaultName } from "./teams.js";
import { print, type OutputFormat } from "./format.js";

/**
 * Post-incident commands (2026-10-28): rotate your identity key, re-key vaults,
 * read the audit trail, and import an identity copied from another machine.
 *
 * All crypto stays on this machine. The server sees public keys, sealed boxes
 * and ciphertext only, as everywhere else in `logicsrc teams`.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64ToUtf8 = (b64: string) => Buffer.from(b64, "base64").toString("utf8");

function personClient() {
  const { client, identity } = authedClient();
  if (identity.keyKind === "machine") {
    throw new Error("This needs a person's login (logicsrc login), not a machine API key.");
  }
  return { client, identity, apiUrl: resolveApiUrl(identity) };
}

/** The server's key must be the one this machine holds, or nothing here can work. */
async function assertLocalKeyIsRegistered(client: TeamClient, keys: IdentityKeyPair): Promise<void> {
  const me = await client.me();
  if (me.user.publicKey !== keys.publicKey) {
    throw new Error(
      `This machine's identity key (${keyFingerprint(keys.publicKey)}) is not the one registered for ${me.user.email} (${keyFingerprint(me.user.publicKey) ?? "none"}). ` +
        "Run this on the machine that holds the registered key, or import it here: logicsrc teams key --import"
    );
  }
  // Half an identity cannot open post-quantum grants, and re-sealing from here
  // would write this account's grants back in the weaker form.
  if (me.user.pqPublicKey && !(await holdsPqKey(keys, me.user.pqPublicKey))) {
    throw new Error(
      `${me.user.email} has a post-quantum identity key registered, and this machine does not hold it. ` +
        "Import the full identity from the machine that upgraded: there `logicsrc teams key`, here `logicsrc teams key --import`."
    );
  }
}

/** True when this identity holds the secret for `pqPublicKey` (its current post-quantum key, or the X-Wing one it kept). */
export async function holdsPqKey(keys: IdentityKeyPair, pqPublicKey: string): Promise<boolean> {
  if (keys.pqSecretKey && keys.pqPublicKey === pqPublicKey) return true;
  return (await xwingPublicKeysOf(keys)).includes(pqPublicKey);
}

/**
 * Copy identity.json aside before it is rewritten: identity.bak-001.json, then
 * -002, and so on, mode 0600. It holds secret keys, and a write that went wrong
 * with no copy would cost every vault grant sealed to them.
 */
export function backupIdentityFile(file = identityPath()): string | null {
  if (!existsSync(file)) return null;
  const stem = file.replace(/\.json$/, "");
  for (let n = 1; n < 1000; n++) {
    const target = `${stem}.bak-${String(n).padStart(3, "0")}.json`;
    if (existsSync(target)) continue;
    copyFileSync(file, target);
    chmodSync(target, 0o600);
    return target;
  }
  throw new Error(`Too many identity backups beside ${file}; clear some out first.`);
}

// ------------------------------------------------------------------ pq-upgrade

/**
 * `pq-upgrade` with LOGICSRC_IDENTITY_KEY set: the identity lives in a secret
 * store, not on this box, so nothing is written or registered here. It prints
 * the identity with an ML-KEM-1024 key added; the caller stores that in place
 * of the old value, and the next command run with it registers the new public
 * key (ensureApiKeyIdentity). Until then nothing changed anywhere, so a run that
 * dies before the key is stored loses nothing and orphans no grant.
 */
async function printUpgradedEnvKey(): Promise<void> {
  const token = envApiKey();
  const stored = token ? readIdentity(keyIdentityPath(token)) : undefined;
  if (stored?.keyKind === "user") {
    throw new Error(
      "LOGICSRC_IDENTITY_KEY here is a person's identity. Its post-quantum upgrade re-seals that person's grants and needs the " +
        "identity challenge: run logicsrc teams pq-upgrade on a machine with the person's login, then store the new `logicsrc teams key` output."
    );
  }
  const current = parseIdentitySecret(envIdentityKey() ?? "");
  if (!needsPqUpgrade(current)) {
    process.stdout.write(`${exportIdentitySecret(current)}\n`);
    console.error("LOGICSRC_IDENTITY_KEY already holds an ML-KEM-1024 key; nothing to do (printed unchanged).");
    return;
  }
  const upgraded = await upgradePqKeys({ publicKey: "", ...current });
  process.stdout.write(`${exportIdentitySecret(upgraded)}\n`);
  console.error(
    "That is LOGICSRC_IDENTITY_KEY with an ML-KEM-1024 post-quantum key added. Store it in place of the old value. " +
      "Nothing changed on the server: the next logicsrc command run with the new value registers its public key. " +
      "Each run of this prints a NEW key, so store one and use only that one. Grants made before stay classical until re-granted."
  );
}

/**
 * `logicsrc teams pq-upgrade`: give an existing identity an ML-KEM-1024
 * post-quantum key (or move it there from the 2026-12-04 X-Wing / ML-KEM-768
 * one) and re-seal every vault grant this account holds in the pq2 wrap.
 *
 * Adding a FIRST post-quantum key stays explicit, because of what it does to
 * other machines: a copy of this identity elsewhere (a second laptop, a key
 * pasted into the web app) holds only the X25519 half and stops opening vaults
 * until the full identity is imported there. Moving an X-Wing key to ML-KEM-1024
 * also runs on its own (see autoPqUpgrade): that identity already opted in.
 *
 * Nothing becomes unopenable on the way: the X-Wing seed is kept in
 * identity.json as `legacyPqSecretKey`, the old file is copied aside first,
 * the grants being replaced are copied to pq-grants.bak-NNN.json, and every
 * re-sealed grant is opened again before it is sent.
 *
 * It does NOT change the vault keys. A grant recorded before this ran still
 * wraps the same vault key under the older scheme, so finish with a re-key
 * (`logicsrc teams rekey <team> --all`), which makes the recorded copy useless.
 */
/** Grants re-sealed per request: ~90 KB of hybrid grants, under any server or proxy body limit. */
const PQ_RESEAL_BATCH = 40;

type PqCounts = { grants: number; postQuantum: number; mlkem1024: number; xwing: number; classical: number };
function countGrants(grants: Array<{ wrappedDek: string }>): PqCounts {
  const v = grants.map((g) => pqWrapVersion(g.wrappedDek));
  const mlkem1024 = v.filter((x) => x === 2).length;
  const xwing = v.filter((x) => x === 1).length;
  return { grants: grants.length, postQuantum: mlkem1024 + xwing, mlkem1024, xwing, classical: grants.length - mlkem1024 - xwing };
}

/** Keep a copy of the grants about to be replaced (ciphertext only, 0600) beside identity.json. */
function backupGrants(grants: Array<{ vaultId: string; team?: string; vault?: string; wrappedDek: string }>): string | null {
  if (!grants.length) return null;
  const stem = identityPath().replace(/identity\.json$/, "pq-grants");
  for (let n = 1; n < 1000; n++) {
    const target = `${stem}.bak-${String(n).padStart(3, "0")}.json`;
    if (existsSync(target)) continue;
    writeFileSync(target, JSON.stringify({ savedAt: new Date().toISOString(), grants }, null, 2), { mode: 0o600 });
    chmodSync(target, 0o600);
    return target;
  }
  return null;
}

/**
 * The upgrade itself, shared by the command and the automatic run. Returns how
 * many grants were re-sealed. Throws before changing anything it cannot finish.
 */
export async function runPqUpgrade(
  client: TeamClient,
  identity: NonNullable<ReturnType<typeof readIdentity>>,
  options: { batchSize?: number; quiet?: boolean } = {}
): Promise<{ email: string; regranted: number; upgraded: boolean; after: PqCounts }> {
  if (!identity.keys?.secretKey || (await publicKeyForSecret(identity.keys.secretKey)) !== identity.keys.publicKey) {
    throw new Error(`${identityPath()} is missing or damaged; cannot prove the current key.`);
  }
  const me = await client.me();
  if (me.user.publicKey !== identity.keys.publicKey) {
    throw new Error(
      `This machine's identity key (${keyFingerprint(identity.keys.publicKey)}) is not the one registered for ${me.user.email} (${keyFingerprint(me.user.publicKey) ?? "none"}). ` +
        "Run this on the machine that holds the registered key, or import it here: logicsrc teams key --import"
    );
  }
  if (me.user.pqPublicKey === undefined) {
    throw new Error(`${resolveApiUrl(identity)} does not store post-quantum keys yet (it is running an older server). Nothing changed.`);
  }
  let keys: IdentityKeyPair = identity.keys;
  if (me.user.pqPublicKey && !(await holdsPqKey(keys, me.user.pqPublicKey))) {
    throw new Error(
      `${me.user.email} already has a post-quantum key, registered from another machine. Import the full identity here instead of making a second one: ` +
        "there `logicsrc teams key`, here `logicsrc teams key --import`."
    );
  }

  let upgraded = false;
  if (needsPqUpgrade(keys)) {
    keys = await upgradePqKeys(keys);
    upgraded = true;
    // On disk (with the old file copied aside) BEFORE the server hears of it: a
    // grant sealed to a key whose secret was lost could never be opened.
    const backup = backupIdentityFile();
    saveIdentity({ ...(readIdentity() ?? identity), keys, pqResealPending: true });
    if (backup && !options.quiet) console.error(`Kept the previous identity file at ${backup} (0600).`);
  }
  if ((await pqPublicKeyForSecret(keys.pqSecretKey!)) !== keys.pqPublicKey) {
    throw new Error(`${identityPath()} is damaged: its post-quantum public key does not match its secret key.`);
  }

  // In batches. A hybrid grant is ~2.1 KB, so a person holding hundreds of them
  // does not fit one request; and unlike a rotation nothing here needs to be
  // atomic across vaults: the X25519 key is unchanged and the X-Wing seed is
  // kept, so a grant opens whether or not its turn has come. The first batch
  // registers the key; the server accepts the same key again, so a run that
  // stops partway is simply re-run.
  const batchSize = Math.max(1, options.batchSize ?? PQ_RESEAL_BATCH);
  let regranted = 0;
  let registered = me.user.pqPublicKey === keys.pqPublicKey;
  let backedUp = false;
  for (let round = 1, conflicts = 0; ; round++) {
    const { grants } = await client.myGrants();
    if (!backedUp) {
      const file = backupGrants(grants.filter((g) => !isCurrentPqWrap(g.wrappedDek)));
      if (file && !options.quiet) console.error(`Kept a copy of the grants being re-sealed at ${file} (0600).`);
      backedUp = true;
    }
    const todo = grants.filter((g) => !isCurrentPqWrap(g.wrappedDek)).slice(0, batchSize);
    if (!todo.length && registered) break;
    if (round > grants.length + 5) throw new Error("Vault grants kept changing while re-sealing them. Run this again.");
    const resealed: Array<{ vaultId: string; wrappedDek: string }> = [];
    for (const g of todo) {
      const dek = await unwrapVaultKey(g.wrappedDek, keys);
      const wrappedDek = await wrapVaultKey(dek, keys);
      // Open what we are about to hand over: it replaces the only copy we hold.
      if (!isCurrentPqWrap(wrappedDek) || (await unwrapVaultKey(wrappedDek, keys)) !== dek) {
        throw new Error(`The re-sealed grant for ${g.team}/${g.vault} did not open again. Nothing changed for it.`);
      }
      resealed.push({ vaultId: g.vaultId, wrappedDek });
    }
    const challenge = await client.identityChallenge();
    const answer = b64ToUtf8(await unwrapVaultKey(challenge.sealed, keys, { enforcePqFloor: false }));
    try {
      const result = await client.registerPqKey({ pqPublicKey: keys.pqPublicKey!, challengeId: challenge.challengeId, answer, grants: resealed });
      if (result.pqPublicKey !== keys.pqPublicKey) {
        throw new Error(`${resolveApiUrl(identity)} did not store the ML-KEM-1024 key (it may be running an older server). Your vaults still open; nothing else changed.`);
      }
      regranted += result.regranted;
      registered = true;
      conflicts = 0;
      if (!options.quiet && process.stderr.isTTY && grants.length > batchSize) process.stderr.write(`\r  re-sealed ${regranted} grant(s)`);
    } catch (error) {
      // A grant removed while we were re-sealing: read them again.
      if (error instanceof TeamApiError && error.status === 409 && (error as TeamApiError).message.includes("Re-read") && ++conflicts < 3) { await sleep(500); continue; }
      throw error;
    }
  }
  if (!options.quiet && process.stderr.isTTY && regranted > batchSize) process.stderr.write("\n");
  const after = countGrants((await client.myGrants()).grants);
  const stored = readIdentity();
  if (stored?.keys?.publicKey === keys.publicKey) {
    const { pqResealPending: _done, ...rest } = stored;
    saveIdentity({ ...rest, keys, pqRegistered: true });
  }
  // Every grant this identity holds is now pq2 and opened again above: from here
  // on this machine refuses any grant to it below pq2 (pq-policy.ts).
  if (after.grants > 0 && after.mlkem1024 === after.grants) raiseSelfPin(keys.publicKey, 2);
  return { email: me.user.email, regranted, upgraded, after };
}

export async function teamsPqUpgradeAction(options: { status?: boolean; batchSize?: number; format: OutputFormat }): Promise<void> {
  if (!options.status && envIdentityKey()) {
    await printUpgradedEnvKey();
    return;
  }
  const { client, identity } = personClient();
  if (options.status) {
    const me = await client.me();
    const { grants } = await client.myGrants();
    const kind = pqPublicKeyKindLabel(me.user.pqPublicKey);
    print({ email: me.user.email, postQuantumKey: kind, heldLocally: Boolean(identity.keys?.pqSecretKey), ...countGrants(grants) }, options.format);
    return;
  }
  const result = await runPqUpgrade(client, identity, { batchSize: options.batchSize });
  console.error(`ML-KEM-1024 post-quantum key registered for ${result.email}. Re-sealed ${result.regranted} vault grant(s) in the hybrid (X25519 + ML-KEM-1024) wrap.`);
  console.error(
    "Next:\n" +
      "  1. Other machines and browsers holding this identity now need the full key: here `logicsrc teams key`, there `logicsrc teams key --import` (or paste it on the vault page).\n" +
      "  2. Re-key your vaults so a copy of an old grant opens nothing: logicsrc teams rekey <team> --all\n" +
      "  3. Teammates and machine keys get ML-KEM-1024 grants once they upgrade too (CLI 0.20.0+ does it on its next command), then re-key."
  );
  print({ email: result.email, regranted: result.regranted, ...result.after }, options.format);
}

function pqPublicKeyKindLabel(pqPublicKey: string | null | undefined): string {
  if (!pqPublicKey) return "none";
  const n = Buffer.from(pqPublicKey, "base64").length;
  return n === 1568 ? "ML-KEM-1024" : n === 1216 ? "X-Wing (ML-KEM-768)" : "unknown";
}

/**
 * Run before `teams`/`secrets`/`credentials` commands: an identity that already
 * opted into post-quantum grants with an X-Wing (ML-KEM-768) key, or whose
 * upgrade stopped partway, moves to ML-KEM-1024 and re-seals its grants. Never
 * fails the command it runs before: on any error it says so and carries on.
 * LOGICSRC_PQ_AUTO_UPGRADE=off skips it.
 */
export async function autoPqUpgrade(): Promise<void> {
  if (/^(0|off|false|no)$/i.test(process.env.LOGICSRC_PQ_AUTO_UPGRADE ?? "")) return;
  const identity = readIdentity();
  if (!identity?.apiToken || !identity.keys?.secretKey || !identity.keys.pqSecretKey) return;
  if (!needsPqUpgrade(identity.keys) && !identity.pqResealPending) return;
  try {
    const { client } = authedClient();
    const result = await runPqUpgrade(client, identity, { quiet: true });
    if (result.upgraded || result.regranted) {
      console.error(
        `logicsrc: moved your post-quantum key to ML-KEM-1024 and re-sealed ${result.regranted} vault grant(s). ` +
          "Browsers or machines holding a copy of this identity need the new full key: `logicsrc teams key`, then paste or `teams key --import` there."
      );
    }
  } catch (error) {
    console.error(`logicsrc: the ML-KEM-1024 upgrade did not finish (${error instanceof Error ? error.message : String(error)}). Your vaults still open; it will retry on the next command, or run: logicsrc teams pq-upgrade`);
  }
}

// ------------------------------------------------------------- rotate-identity

export async function teamsRotateIdentityAction(options: { format: OutputFormat }): Promise<void> {
  const { client, identity, apiUrl } = personClient();
  if (!identity.keys?.secretKey || (await publicKeyForSecret(identity.keys.secretKey)) !== identity.keys.publicKey) {
    throw new Error(`${identityPath()} is missing or damaged; cannot prove the current key.`);
  }
  await assertLocalKeyIsRegistered(client, identity.keys);

  // Only a server that stores post-quantum keys can be handed hybrid grants: an
  // older one would keep the grants and forget the key that teammates need.
  const pqReady = (await client.me()).user.pqPublicKey !== undefined;
  const generated = await generateIdentityKeyPair();
  const next = pqReady ? generated : { publicKey: generated.publicKey, secretKey: generated.secretKey };
  // Keep the new key on disk BEFORE the server switches to it: if this process
  // dies between the server's commit and the local write, the key is not lost.
  const pending = `${identityPath()}.next`;
  saveIdentity({ ...identity, keys: next }, pending);

  let result: Awaited<ReturnType<TeamClient["rotateIdentity"]>> | undefined;
  for (let attempt = 1; attempt <= 3 && !result; attempt++) {
    const { grants } = await client.myGrants();
    const resealed: Array<{ vaultId: string; wrappedDek: string }> = [];
    for (const g of grants) {
      const dek = await unwrapVaultKey(g.wrappedDek, identity.keys);
      resealed.push({ vaultId: g.vaultId, wrappedDek: await wrapVaultKey(dek, pqReady ? next : next.publicKey) });
    }
    const challenge = await client.identityChallenge();
    const answer = b64ToUtf8(await unwrapVaultKey(challenge.sealed, identity.keys, { enforcePqFloor: false }));
    try {
      result = await client.rotateIdentity({ publicKey: next.publicKey, ...(pqReady ? { pqPublicKey: next.pqPublicKey } : {}), challengeId: challenge.challengeId, answer, grants: resealed });
    } catch (error) {
      // A grant added or removed while we were re-sealing: read them again.
      if (error instanceof TeamApiError && error.status === 409 && attempt < 3) { await sleep(500); continue; }
      rmSync(pending, { force: true });
      throw error;
    }
  }
  if (!result) {
    rmSync(pending, { force: true });
    throw new Error("Identity rotation did not complete; nothing changed.");
  }

  const stored = readIdentity() ?? identity;
  saveIdentity({ ...stored, keys: next });
  rmSync(pending, { force: true });
  repinKey(apiUrl, identity.email, next.publicKey);

  console.error(
    `Rotated your identity key: ${result.previousFingerprint} -> ${result.fingerprint}. Re-sealed ${result.regranted} vault grant(s). ` +
      `${identityPath()} now holds the new key (0600).`
  );
  console.error(
    "The vault keys themselves did not change. If the old secret key leaked, re-key the vaults now: logicsrc teams rekey <team> --all\n" +
      "Other machines with the old key must import the new one (logicsrc teams key here, then logicsrc teams key --import there). " +
      "Teammates will see your fingerprint change and must confirm it before granting you anything."
  );
  print({ previousFingerprint: result.previousFingerprint, fingerprint: result.fingerprint, regranted: result.regranted }, options.format);
}

// ------------------------------------------------------------------ key import

export async function teamsKeyImportAction(options: { format: OutputFormat }): Promise<void> {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) throw new Error("Paste the identity secret key (or the whole identity.json) on stdin.");
  const keys = await installIdentitySecret(raw);
  print({ fingerprint: keyFingerprint(keys.publicKey), postQuantum: Boolean(keys.pqSecretKey), file: identityPath() }, options.format);
}

/** Make this the machine's identity key, once the account confirms it is the registered one. The previous file is kept beside it. */
export async function installIdentitySecret(raw: string): Promise<IdentityKeyPair> {
  const { secretKey, pqSecretKey, legacyPqSecretKey } = parseIdentitySecret(raw);
  const publicKey = await publicKeyForSecret(secretKey);
  const pqPublicKey = pqSecretKey ? await pqPublicKeyForSecret(pqSecretKey) : undefined;
  const current = readIdentity();
  if (current?.apiToken) {
    const { client } = authedClient();
    const me = await client.me();
    if (me.user.publicKey && me.user.publicKey !== publicKey) {
      throw new Error(
        `That key (${keyFingerprint(publicKey)}) is not the one registered for ${me.user.email} (${keyFingerprint(me.user.publicKey)}). Nothing written.`
      );
    }
    const legacyPub = legacyPqSecretKey ? await pqPublicKeyForSecret(legacyPqSecretKey) : undefined;
    if (me.user.pqPublicKey && pqPublicKey && me.user.pqPublicKey !== pqPublicKey && me.user.pqPublicKey !== legacyPub) {
      throw new Error(`The post-quantum half of that key is not the one registered for ${me.user.email}. Nothing written.`);
    }
    if (me.user.pqPublicKey && !pqPublicKey) {
      throw new Error(
        `${me.user.email} has a post-quantum key registered, and what you pasted holds only the older half, so it could not open your vaults. ` +
          "Print the full identity on the machine that has it (logicsrc teams key, CLI 0.19.0 or later) and paste that. Nothing written."
      );
    }
    if (!me.user.publicKey) await client.uploadPublicKey(publicKey, pqPublicKey);
  }
  if (current?.keys?.secretKey && current.keys.publicKey !== publicKey && existsSync(identityPath())) {
    console.error(`Replacing this machine's previous identity key (${keyFingerprint(current.keys.publicKey)}).`);
  }
  // Never drop a post-quantum half this machine already holds for the same identity.
  const kept = !pqSecretKey && current?.keys?.publicKey === publicKey && current.keys.pqSecretKey
    ? { pqPublicKey: current.keys.pqPublicKey, pqSecretKey: current.keys.pqSecretKey, ...(current.keys.legacyPqSecretKey ? { legacyPqSecretKey: current.keys.legacyPqSecretKey } : {}) }
    : {};
  // An X-Wing seed this machine kept for pq1 grants survives an import of the same identity without it.
  const legacy = legacyPqSecretKey ?? (current?.keys?.publicKey === publicKey ? current.keys.legacyPqSecretKey : undefined);
  const keys = { publicKey, secretKey, ...(pqSecretKey ? { pqPublicKey, pqSecretKey, ...(legacy && legacy !== pqSecretKey ? { legacyPqSecretKey: legacy } : {}) } : kept) };
  backupIdentityFile();
  saveIdentity({ ...(current ?? { createdAt: new Date().toISOString() }), keys } as Parameters<typeof saveIdentity>[0]);
  console.error(`Imported identity key ${keyFingerprint(publicKey)}${keys.pqSecretKey ? " (with its post-quantum half)" : ""} into ${identityPath()} (0600).`);
  return keys as IdentityKeyPair;
}

// ----------------------------------------------------------------------- rekey

export interface RekeyOptions {
  all?: boolean;
  acceptKeyChange?: string[];
  concurrency?: number;
  dryRun?: boolean;
  format: OutputFormat;
}

interface RekeyOutcome {
  vault: string;
  status: "rekeyed" | "planned" | "skipped" | "failed";
  secrets?: number;
  members?: number;
  machineKeys?: number;
  keysDropped?: string[];
  repaired?: number;
  unreadable?: string[];
  keyVersion?: number;
  /** Grants written in the post-quantum wrap, and in the plain X25519 one (holders with no post-quantum key yet). */
  pq?: number;
  classical?: number;
  note?: string;
}

interface Retired {
  vaultId: string;
  vault: string;
  oldDeks: string[];
}

/**
 * Check every secret opens under the vault's CURRENT key. A value that does
 * not, but opens under a retired one, was pushed by a client that read the old
 * key just before the re-key: re-seal it under the current key. Values never
 * change here (the fingerprint is checked both ways).
 */
export async function verifyAndRepair(client: TeamClient, identityKeys: IdentityKeyPair, retired: Retired) {
  const { wrappedDek, keyVersion } = await client.getMyGrant(retired.vaultId);
  const dek = await unwrapVaultKey(wrappedDek, identityKeys);
  const { secrets } = await client.listSecrets(retired.vaultId);
  const repairs: Array<{ name: string; nonce: string; ciphertext: string; fingerprint: string }> = [];
  const unreadable: string[] = [];
  for (const s of secrets) {
    let value: string | null = null;
    try {
      value = await decryptValue({ nonce: s.nonce, ciphertext: s.ciphertext }, dek);
      if (fingerprintsEqual(s.fingerprint, fingerprintValue(value))) continue;
      value = null;
    } catch { /* not under the current key */ }
    for (const old of retired.oldDeks) {
      try {
        const v = await decryptValue({ nonce: s.nonce, ciphertext: s.ciphertext }, old);
        if (fingerprintsEqual(s.fingerprint, fingerprintValue(v))) { value = v; break; }
      } catch { /* try the next */ }
    }
    if (value === null) { unreadable.push(s.name); continue; }
    const sealed = await encryptValue(value, dek);
    repairs.push({ name: s.name, nonce: sealed.nonce, ciphertext: sealed.ciphertext, fingerprint: fingerprintValue(value) });
  }
  if (repairs.length) await client.putSecrets(retired.vaultId, repairs, [], keyVersion);
  return { repaired: repairs.length, unreadable, secrets: secrets.length };
}

async function rekeyOne(
  client: TeamClient,
  identity: { email: string; keys: IdentityKeyPair },
  apiUrl: string,
  v: RemoteVault,
  options: RekeyOptions,
  retiredOut: Retired[]
): Promise<RekeyOutcome> {
  if (!v.hasAccess) return { vault: v.name, status: "skipped", note: "you hold no grant" };
  const accept = options.acceptKeyChange ?? [];
  const oldDeks: string[] = [];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const [{ wrappedDek }, { secrets }, { grants }, { keyGrants }] = await Promise.all([
      client.getMyGrant(v.id),
      client.listSecrets(v.id),
      client.listGrants(v.id),
      client.listKeyGrants(v.id)
    ]);
    // Seal only to keys this machine has pinned (or pins now, first use).
    for (const g of grants) {
      if (!g.hasAccess || !g.publicKey) continue;
      if (g.email.toLowerCase() === identity.email.toLowerCase()) {
        if (g.publicKey !== identity.keys.publicKey) throw new Error(`The server holds a different key for you (${keyFingerprint(g.publicKey)}) than this machine (${keyFingerprint(identity.keys.publicKey)}). Refusing to re-key.`);
        continue;
      }
      checkAndPinKey(apiUrl, g.email, g.publicKey, accept);
    }
    for (const k of keyGrants) {
      if (k.publicKey) checkAndPinKey(apiUrl, `key:${k.keyId}`, k.publicKey, accept.includes(k.name) || accept.includes(k.keyId) || accept.includes(`key:${k.keyId}`));
    }
    const oldDek = await unwrapVaultKey(wrappedDek, identity.keys);
    if (!oldDeks.includes(oldDek)) oldDeks.push(oldDek);
    const plan = await planVaultRekey({
      myWrappedDek: wrappedDek,
      identity: identity.keys,
      secrets: secrets.map((s) => ({ name: s.name, nonce: s.nonce, ciphertext: s.ciphertext, fingerprint: s.fingerprint })),
      // Our own post-quantum key comes from this machine, never from the server:
      // a grant sealed to a key we do not hold would lock us out of the vault.
      members: grants.map((g) => ({
        email: g.email,
        publicKey: g.publicKey,
        pqPublicKey: g.email.toLowerCase() === identity.email.toLowerCase() ? (identity.keys.pqSecretKey ? identity.keys.pqPublicKey : null) : g.pqPublicKey,
        status: g.status,
        hasAccess: g.hasAccess
      })),
      scope: "all",
      machineKeys: keyGrants.map((k) => ({ keyId: k.keyId, name: k.name, owner: k.owner, publicKey: k.publicKey, pqPublicKey: k.pqPublicKey }))
    });
    const pq = plan.grants.filter((g) => isPqWrapped(g.wrappedDek)).length + plan.keyGrants.filter((g) => isPqWrapped(g.wrappedDek)).length;
    const classical = plan.grants.length + plan.keyGrants.length - pq;
    if (options.dryRun) {
      return { vault: v.name, status: "planned", secrets: plan.secrets.length, members: plan.grants.length, machineKeys: plan.keyGrants.length, keysDropped: plan.keysDropped, pq, classical };
    }
    try {
      const result = await client.rekeyVault(v.id, { grants: plan.grants, secrets: plan.secrets, revoke: plan.revoked, keyGrants: plan.keyGrants });
      const retired = { vaultId: v.id, vault: v.name, oldDeks };
      retiredOut.push(retired);
      const check = await verifyAndRepair(client, identity.keys, retired);
      return {
        vault: v.name,
        status: "rekeyed",
        secrets: result.rekeyed,
        members: result.granted.length,
        machineKeys: result.keysResealed?.length ?? 0,
        keysDropped: result.keysDropped ?? [],
        repaired: check.repaired,
        unreadable: check.unreadable,
        keyVersion: result.keyVersion,
        pq,
        classical
      };
    } catch (error) {
      // 409: a push changed the vault between our read and the re-key. Read again.
      if (error instanceof TeamApiError && error.status === 409 && attempt < 4) { await sleep(400 * attempt); continue; }
      throw error;
    }
  }
  return { vault: v.name, status: "failed", note: "kept changing under us" };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export async function teamsRekeyAction(slug: string, project: string | undefined, env: string | undefined, options: RekeyOptions): Promise<void> {
  const { client, identity, apiUrl } = personClient();
  await assertLocalKeyIsRegistered(client, identity.keys);
  const { vaults } = await client.listVaults(slug);
  let selected: RemoteVault[];
  if (options.all) {
    if (project || env) throw new Error("Give <project> <env> or --all, not both.");
    selected = vaults;
  } else {
    if (!project || !env) throw new Error("Re-key which vault? Give <project> <env>, or --all for every vault you can open.");
    const name = vaultName(project, env);
    const found = vaults.find((v) => v.name === name);
    if (!found) throw new Error(`Vault "${name}" not found in team "${slug}".`);
    selected = [found];
  }

  const retired: Retired[] = [];
  let done = 0;
  const outcomes = await mapLimit(selected, Math.max(1, Math.min(options.concurrency ?? 4, 8)), async (v) => {
    try {
      return await rekeyOne(client, identity, apiUrl, v, options, retired);
    } catch (error) {
      return { vault: v.name, status: "failed", note: error instanceof Error ? error.message.split("\n")[0] : String(error) } as RekeyOutcome;
    } finally {
      done++;
      if (selected.length > 1 && process.stderr.isTTY) process.stderr.write(`\r  ${done}/${selected.length} vaults`);
    }
  });
  if (selected.length > 1 && process.stderr.isTTY) process.stderr.write("\n");

  // A push that read the old key moments before a re-key can land after the
  // per-vault check. One more pass over everything re-keyed catches it.
  let lateRepairs = 0;
  if (!options.dryRun && retired.length) {
    await sleep(2000);
    const byVault = new Map(outcomes.map((o) => [o.vault, o]));
    await mapLimit(retired, Math.max(1, Math.min(options.concurrency ?? 4, 8)), async (r) => {
      try {
        const check = await verifyAndRepair(client, identity.keys, r);
        lateRepairs += check.repaired;
        const o = byVault.get(r.vault);
        if (o) { o.repaired = (o.repaired ?? 0) + check.repaired; o.unreadable = check.unreadable; }
      } catch (error) {
        const o = byVault.get(r.vault);
        if (o) o.note = `verify failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    });
  }

  const count = (s: RekeyOutcome["status"]) => outcomes.filter((o) => o.status === s).length;
  const unreadable = outcomes.filter((o) => o.unreadable?.length);
  console.error(
    options.dryRun
      ? `Dry run: ${count("planned")} vault(s) would be re-keyed, ${count("skipped")} skipped, ${count("failed")} cannot be.`
      : `Re-keyed ${count("rekeyed")} vault(s); ${count("skipped")} skipped (no grant), ${count("failed")} failed. ` +
          `Repaired ${outcomes.reduce((n, o) => n + (o.repaired ?? 0), 0)} value(s) written under a retired key (${lateRepairs} in the final pass).` +
          (unreadable.length ? ` ${unreadable.length} vault(s) hold values that open under no key we know: see "unreadable".` : "")
  );
  print(
    outcomes.map((o) => ({
      vault: o.vault,
      status: o.status,
      secrets: o.secrets ?? "",
      members: o.members ?? "",
      machineKeys: o.machineKeys ?? "",
      postQuantum: o.pq === undefined ? "" : o.classical ? `${o.pq}/${o.pq + o.classical} grants` : "yes",
      ...(o.keysDropped?.length ? { keysDropped: o.keysDropped.join(",") } : {}),
      ...(o.repaired ? { repaired: o.repaired } : {}),
      ...(o.unreadable?.length ? { unreadable: o.unreadable.join(",") } : {}),
      ...(o.note ? { note: o.note } : {})
    })),
    options.format
  );
  if (count("failed")) process.exitCode = 1;
}

// ----------------------------------------------------------------------- audit

function parseSince(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const m = /^(\d+)\s*(m|h|d|w)$/i.exec(value.trim());
  if (m) return Date.now() - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2]!.toLowerCase() as "m"];
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`Cannot read --since "${value}". Use 24h, 7d, or a date.`);
  return t;
}

export async function teamsAuditAction(
  slug: string,
  project: string | undefined,
  env: string | undefined,
  options: { actor?: string; action?: string; since?: string; limit?: string; format: OutputFormat }
): Promise<void> {
  const { client } = authedClient();
  if (project && !env) throw new Error("Give both <project> and <env>, or neither.");
  const { audit } = await client.teamAudit(slug, {
    vault: project && env ? vaultName(project, env) : undefined,
    actor: options.actor,
    action: options.action,
    since: parseSince(options.since),
    limit: options.limit ? Number(options.limit) : 200
  });
  print(
    audit.length
      ? audit.map((a) => ({
          at: new Date(a.at).toISOString().replace("T", " ").slice(0, 19),
          actor: a.actor ?? "?",
          via: a.apiKey ? `${a.apiKeyKind === "machine" ? "machine:" : ""}${a.apiKey}` : "",
          action: a.action,
          vault: a.vault ?? "",
          target: a.apiKey ? "" : (a.target ?? ""),
          ip: a.ip ?? "",
          userAgent: options.format === "table" ? (a.userAgent ?? "").slice(0, 40) : (a.userAgent ?? "")
        }))
      : [{ note: "No audit rows match." }],
    options.format
  );
}

export { splitVaultName };

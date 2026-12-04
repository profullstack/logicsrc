import { chmodSync, copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import {
  TeamApiError,
  checkAndPinKey,
  decryptValue,
  encryptValue,
  fingerprintValue,
  fingerprintsEqual,
  generateIdentityKeyPair,
  generatePqKeyPair,
  identityPath,
  isPqWrapped,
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
  type IdentityKeyPair,
  type RemoteVault,
  type TeamClient
} from "@logicsrc/plugin-credential-sharing";
import { authedClient, parseIdentitySecret, splitVaultName, vaultName } from "./teams.js";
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
  if (me.user.pqPublicKey && (!keys.pqSecretKey || keys.pqPublicKey !== me.user.pqPublicKey)) {
    throw new Error(
      `${me.user.email} has a post-quantum identity key registered, and this machine does not hold it. ` +
        "Import the full identity from the machine that upgraded: there `logicsrc teams key`, here `logicsrc teams key --import`."
    );
  }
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
 * `logicsrc teams pq-upgrade`: give an existing identity a post-quantum key and
 * re-seal every vault grant this account holds in the hybrid wrap.
 *
 * Explicit rather than automatic, because of what it does to other machines: a
 * copy of this identity elsewhere (a second laptop, a key pasted into the web
 * app) holds only the X25519 half and stops opening vaults until the full
 * identity is imported there.
 *
 * It does NOT change the vault keys. A grant recorded before this ran still
 * wraps the same vault key under X25519 alone, so finish with a re-key
 * (`logicsrc teams rekey <team> --all`), which makes the recorded copy useless.
 */
/** Grants re-sealed per request: ~70 KB of hybrid grants, under any server or proxy body limit. */
const PQ_RESEAL_BATCH = 40;

export async function teamsPqUpgradeAction(options: { status?: boolean; batchSize?: number; format: OutputFormat }): Promise<void> {
  const { client, identity } = personClient();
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
  if (me.user.pqPublicKey && (!keys.pqSecretKey || keys.pqPublicKey !== me.user.pqPublicKey)) {
    throw new Error(
      `${me.user.email} already has a post-quantum key, registered from another machine. Import the full identity here instead of making a second one: ` +
        "there `logicsrc teams key`, here `logicsrc teams key --import`."
    );
  }

  const count = (grants: Array<{ wrappedDek: string }>) => {
    const pq = grants.filter((g) => isPqWrapped(g.wrappedDek)).length;
    return { grants: grants.length, postQuantum: pq, classical: grants.length - pq };
  };
  if (options.status) {
    const { grants } = await client.myGrants();
    print({ email: me.user.email, postQuantumKey: me.user.pqPublicKey ? "registered" : "none", heldLocally: Boolean(keys.pqSecretKey), ...count(grants) }, options.format);
    return;
  }

  if (!keys.pqSecretKey) {
    keys = { ...keys, ...(await generatePqKeyPair()) };
    // On disk (with the old file copied aside) BEFORE the server hears of it: a
    // grant sealed to a key whose secret was lost could never be opened.
    const backup = backupIdentityFile();
    saveIdentity({ ...(readIdentity() ?? identity), keys });
    if (backup) console.error(`Kept the previous identity file at ${backup} (0600).`);
  }
  if ((await pqPublicKeyForSecret(keys.pqSecretKey!)) !== keys.pqPublicKey) {
    throw new Error(`${identityPath()} is damaged: its post-quantum public key does not match its secret key.`);
  }

  // In batches. A hybrid grant is ~1.7 KB, so a person holding hundreds of them
  // does not fit one request; and unlike a rotation nothing here needs to be
  // atomic across vaults: the X25519 key is unchanged, so a grant opens whether
  // or not its turn has come. The first batch registers the key; the server
  // accepts the same key again, so a run that stops partway is simply re-run.
  const batchSize = Math.max(1, options.batchSize ?? PQ_RESEAL_BATCH);
  let regranted = 0;
  let registered = Boolean(me.user.pqPublicKey);
  let after: Array<{ wrappedDek: string }> = [];
  for (let round = 1, conflicts = 0; ; round++) {
    const { grants } = await client.myGrants();
    const todo = grants.filter((g) => !isPqWrapped(g.wrappedDek)).slice(0, batchSize);
    if (!todo.length && registered) break;
    if (round > grants.length + 5) throw new Error("Vault grants kept changing while re-sealing them. Run this again.");
    const resealed: Array<{ vaultId: string; wrappedDek: string }> = [];
    for (const g of todo) {
      const dek = await unwrapVaultKey(g.wrappedDek, keys);
      const wrappedDek = await wrapVaultKey(dek, keys);
      // Open what we are about to hand over: it replaces the only copy we hold.
      if ((await unwrapVaultKey(wrappedDek, keys)) !== dek) throw new Error(`The re-sealed grant for ${g.team}/${g.vault} did not open again. Nothing changed.`);
      resealed.push({ vaultId: g.vaultId, wrappedDek });
    }
    const challenge = await client.identityChallenge();
    const answer = b64ToUtf8(await unwrapVaultKey(challenge.sealed, keys));
    try {
      const result = await client.registerPqKey({ pqPublicKey: keys.pqPublicKey!, challengeId: challenge.challengeId, answer, grants: resealed });
      regranted += result.regranted;
      registered = true;
      conflicts = 0;
      if (process.stderr.isTTY && grants.length > batchSize) process.stderr.write(`\r  re-sealed ${regranted} grant(s)`);
    } catch (error) {
      // A grant removed while we were re-sealing: read them again.
      if (error instanceof TeamApiError && error.status === 409 && (error as TeamApiError).message.includes("Re-read") && ++conflicts < 3) { await sleep(500); continue; }
      throw error;
    }
  }
  if (process.stderr.isTTY && regranted > batchSize) process.stderr.write("\n");
  after = (await client.myGrants()).grants;
  const stored = readIdentity();
  if (stored?.keys?.publicKey === keys.publicKey) saveIdentity({ ...stored, keys, pqRegistered: true });

  console.error(`Post-quantum key registered for ${me.user.email}. Re-sealed ${regranted} vault grant(s) in the hybrid (X25519 + ML-KEM-768) wrap.`);
  console.error(
    "Next:\n" +
      "  1. Other machines and browsers holding this identity now need the full key: here `logicsrc teams key`, there `logicsrc teams key --import` (or paste it on the vault page).\n" +
      "  2. Re-key your vaults so a copy of an old grant opens nothing: logicsrc teams rekey <team> --all\n" +
      "  3. Teammates and machine keys get post-quantum grants once they upgrade too (machine keys do on their next command, then re-key)."
  );
  print({ email: me.user.email, regranted, ...count(after) }, options.format);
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
    const answer = b64ToUtf8(await unwrapVaultKey(challenge.sealed, identity.keys));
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
  const { secretKey, pqSecretKey } = parseIdentitySecret(raw);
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
    if (me.user.pqPublicKey && pqPublicKey && me.user.pqPublicKey !== pqPublicKey) {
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
    ? { pqPublicKey: current.keys.pqPublicKey, pqSecretKey: current.keys.pqSecretKey }
    : {};
  const keys = { publicKey, secretKey, ...(pqSecretKey ? { pqPublicKey, pqSecretKey } : kept) };
  backupIdentityFile();
  saveIdentity({ ...(current ?? { createdAt: new Date().toISOString() }), keys } as Parameters<typeof saveIdentity>[0]);
  console.error(`Imported identity key ${keyFingerprint(publicKey)}${keys.pqSecretKey ? " (with its post-quantum half)" : ""} into ${identityPath()} (0600).`);
  print({ fingerprint: keyFingerprint(publicKey), postQuantum: Boolean(keys.pqSecretKey), file: identityPath() }, options.format);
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

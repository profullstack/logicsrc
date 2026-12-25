import { auditEvent, createItem, decryptItem, encryptItem, readSession, stableUuid, type VaultMeta, type VaultStore } from "@logicsrc/opencreds";
import {
  envApiKey,
  envIdentityKey,
  identityPath,
  keyFingerprint,
  pqPublicKeyForSecret,
  publicKeyForSecret,
  readActiveKeyIdentity,
  readIdentity,
  verifyIdentityIntegrity
} from "@logicsrc/plugin-credential-sharing";
import { authedClient, exportIdentitySecret, parseIdentitySecret } from "./teams.js";
import { holdsPqKey, installIdentitySecret } from "./hardening.js";

/**
 * One way in for every vault: the identity key that opens the TEAM vaults, kept
 * as an item inside the PERSONAL vault.
 *
 * Whatever opens the personal vault (password, recovery key, email recovery)
 * then opens the team vaults too, on a machine that has never seen the key.
 *
 * Opt-in (`logicsrc teams key --save-to-vault`), because it joins two things
 * that were separate: from then on, whoever opens the personal vault and can
 * sign in to the account reads the team secrets. The item is the switch: once it
 * exists it is kept current, and deleting it turns this off.
 */

export const TEAM_KEY_NAME = "LogicSRC identity key (opens your team vaults)";
const KIND = "logicsrc-identity-key";

export const teamKeyId = (meta: VaultMeta): string => stableUuid("logicsrc-identity-escrow", meta.createdAt ?? meta.kdfSalt);

/** Is a copy kept in this vault? Works with the vault locked. */
export function hasTeamKeyCopy(vault: VaultStore, meta: VaultMeta): boolean {
  const envelope = vault.readEnvelope(teamKeyId(meta));
  return Boolean(envelope && !envelope.deletedAt);
}

async function readCopy(vault: VaultStore, meta: VaultMeta, userKey: Uint8Array): Promise<string | undefined> {
  const envelope = vault.readEnvelope(teamKeyId(meta));
  if (!envelope || envelope.deletedAt) return undefined;
  const body = JSON.parse((await decryptItem(userKey, envelope, meta.namespace)).notes || "{}") as { kind?: string; secret?: string };
  return body.kind === KIND && body.secret ? body.secret : undefined;
}

/**
 * - `off`: no copy in this vault and none asked for, or not a person's login.
 * - `saved` / `current`: the vault holds this machine's registered key.
 * - `restored`: this machine lacked the registered key and now has it, from the vault.
 * - `stale`: neither this machine nor the vault holds the registered key.
 */
export type TeamKeyOutcome = "off" | "saved" | "current" | "restored" | "stale";

/**
 * Bring the copy in the vault and this machine's identity into line with the key
 * registered on the account. The registered key decides: a machine that holds it
 * refreshes the copy, a machine that does not takes it from the copy. A key that
 * is not the registered one is never stored and never installed.
 */
export async function syncTeamKey(vault: VaultStore, meta: VaultMeta, userKey: Uint8Array, opts: { enable?: boolean } = {}): Promise<TeamKeyOutcome> {
  // An API key acts with its own identity; the person's key has no business on that box.
  if (envApiKey() || envIdentityKey() || readActiveKeyIdentity()) return "off";
  const identity = readIdentity();
  if (!identity?.apiToken) return "off";
  const copy = await readCopy(vault, meta, userKey);
  if (!copy && !opts.enable) return "off";

  const { user } = await authedClient().client.me();
  if (!user.publicKey) return "off";
  const keys = identity.keys;
  const holds =
    Boolean(keys?.secretKey) &&
    (await verifyIdentityIntegrity(identity)) &&
    keys!.publicKey === user.publicKey &&
    (!user.pqPublicKey || (await holdsPqKey(keys!, user.pqPublicKey)));

  if (holds) {
    const secret = exportIdentitySecret(keys!);
    if (secret === copy) return "current";
    const item = createItem("note", { name: TEAM_KEY_NAME, notes: JSON.stringify({ kind: KIND, v: 1, publicKey: keys!.publicKey, secret }) });
    item.id = teamKeyId(meta);
    vault.writeEnvelope(await encryptItem(userKey, item, meta.namespace));
    vault.appendAudit(auditEvent({ action: copy ? "item.update" : "item.create", itemId: item.id, itemType: "note", namespace: meta.namespace, reason: "team-identity-key" }));
    return "saved";
  }
  if (!copy) return "stale";
  // Both halves must be the registered ones: half an identity cannot open post-quantum grants.
  const parts = parseIdentitySecret(copy);
  if ((await publicKeyForSecret(parts.secretKey)) !== user.publicKey) return "stale";
  if (user.pqPublicKey && !(await holdsPqKey({ publicKey: user.publicKey, ...parts, ...(parts.pqSecretKey ? { pqPublicKey: await pqPublicKeyForSecret(parts.pqSecretKey) } : {}) }, user.pqPublicKey))) {
    return "stale";
  }
  await installIdentitySecret(copy);
  return "restored";
}

export function describeTeamKey(outcome: TeamKeyOutcome): string {
  switch (outcome) {
    case "saved":
      return "Your team identity key is saved in this vault: its password and recovery key now open your team vaults too.";
    case "restored":
      return `Your team vaults are open on this machine: the identity key came from your vault (${keyFingerprint(readIdentity()!.keys.publicKey)}, ${identityPath()}).`;
    case "stale":
      return (
        "Team vaults: neither this machine nor your vault holds the identity key registered on your account. " +
        "On a machine that opens them, run: logicsrc teams key --save-to-vault"
      );
    default:
      return "";
  }
}

/** `syncTeamKey` for the end of another command: says what changed, and never fails that command. */
export async function syncTeamKeyQuietly(vault: VaultStore, meta: VaultMeta, userKey: Uint8Array, say: (line: string) => void): Promise<TeamKeyOutcome> {
  try {
    const outcome = await syncTeamKey(vault, meta, userKey);
    const line = describeTeamKey(outcome);
    if (line) say(line);
    return outcome;
  } catch (e) {
    say(`Team vaults: could not check the identity key kept in your vault (${(e as Error).message}). Run: logicsrc teams key --from-vault`);
    return "off";
  }
}

/**
 * After this machine's identity changed (rotate-identity, pq-upgrade): the copy
 * in the vault is the old key. Refresh it when the vault is unlocked, else say so.
 */
export async function refreshTeamKeyCopy(vault: VaultStore, push: (userKey: Uint8Array) => Promise<void>, say: (line: string) => void): Promise<void> {
  const meta = vault.readMeta();
  if (!meta || !hasTeamKeyCopy(vault, meta)) return;
  const userKey = readSession(vault.baseDir);
  if (!userKey) {
    say("The copy of your identity key in your personal vault is now the OLD key. Refresh it: logicsrc vault unlock");
    return;
  }
  if ((await syncTeamKeyQuietly(vault, meta, userKey, say)) === "saved") {
    await push(userKey).catch((e: Error) => say(`Vault sync skipped: ${e.message}. Run: logicsrc vault sync`));
  }
}

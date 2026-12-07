import { TeamClient, TeamApiError } from "./client.js";
import { generateIdentityKeyPair, needsPqUpgrade, pqPublicKeyForSecret, pqPublicKeyKind, publicKeyForSecret, upgradePqKeys, type IdentityKeyPair } from "./crypto.js";
import { envIdentityKey, keyIdentityPath, parseIdentitySecret, readIdentity, writeKeyIdentity, type LocalIdentity } from "./identity.js";

/**
 * Headless auth with an API key (`LOGICSRC_API_KEY`, or `logicsrc login --api-key`).
 *
 * A MACHINE key gets its own X25519 identity on first use: generated here,
 * kept at `<home>/keys/<prefix>.json` (0600), and its public half registered on
 * the key row server-side. A person grants the key a vault by sealing the vault
 * key to that public key (`logicsrc teams grant … --key <name>`), so the box
 * never holds, or replaces, the person's own identity key. That replacement is
 * what `login --token` did on a fresh box, and why this exists.
 *
 * A person's (`user`) key passed the same way is recorded as such and borrows
 * this machine's identity.json; nothing is uploaded for it.
 */
export interface EnsureApiKeyOptions {
  apiUrl: string;
  /** Write the token into the identity file (login --api-key). Env-var use leaves it out. */
  persistToken?: boolean;
  /**
   * The key already registered a DIFFERENT public key (another box, or a lost
   * identity file). Replacing it drops every grant sealed to the old one, so it
   * only happens when asked.
   */
  reregister?: boolean;
  /** Identity file to use; defaults to keys/<prefix>.json. */
  file?: string;
  /**
   * The identity's secret keys (portable `teams key` form). Defaults to
   * LOGICSRC_IDENTITY_KEY. When given, no keypair is ever generated or
   * upgraded here and no secret is written to disk: see ensureEnvKeyIdentity.
   */
  identityKey?: string;
}

export interface EnsuredApiKey {
  identity: LocalIdentity;
  file: string;
  /** True when this call registered the public key (first use). */
  registeredNow: boolean;
  /**
   * The identity from LOGICSRC_IDENTITY_KEY has no ML-KEM-1024 key. It is not
   * added here (a key made in a sandbox that is thrown away would orphan the
   * grants sealed to it); `logicsrc teams pq-upgrade` prints an upgraded key to store.
   */
  pqUpgradeNeeded?: boolean;
}

export class ApiKeyAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiKeyAuthError";
  }
}

export async function ensureApiKeyIdentity(token: string, options: EnsureApiKeyOptions): Promise<EnsuredApiKey> {
  if (!token.startsWith("lsk_")) {
    throw new ApiKeyAuthError("That is not a LogicSRC API key (they start with lsk_).");
  }
  const file = options.file ?? keyIdentityPath(token);
  const existing = readIdentity(file);
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const identityKey = options.identityKey ?? envIdentityKey();
  if (identityKey) return ensureEnvKeyIdentity(token, identityKey, file, existing, apiUrl, options);

  // Already set up against this server: no network round trip per command.
  if (
    existing?.registered &&
    existing.apiUrl === apiUrl &&
    !options.reregister &&
    (existing.keyKind === "user" ||
      // A machine identity from before post-quantum keys, or holding the
      // 2026-12-04 X-Wing (ML-KEM-768) one, falls through once, to gain an
      // ML-KEM-1024 key and register it. A machine key lives on one machine, so
      // this cannot strand a copy of the identity somewhere else.
      (existing.keys?.secretKey && existing.pqRegistered && !needsPqUpgrade(existing.keys) && (await publicKeyForSecret(existing.keys.secretKey)) === existing.keys.publicKey))
  ) {
    if (options.persistToken && existing.apiToken !== token) {
      const next = { ...existing, apiToken: token };
      writeKeyIdentity(next, file);
      return { identity: next, file, registeredNow: false };
    }
    return { identity: existing, file, registeredNow: false };
  }

  const client = new TeamClient({ apiUrl, token });
  const me = await fetchMe(client, token, apiUrl);

  const now = new Date().toISOString();
  const base = {
    apiUrl,
    email: me.user.email ?? undefined,
    userId: me.user.id,
    keyId: me.key?.id,
    keyName: me.key?.name,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(options.persistToken ? { apiToken: token } : {})
  };

  // A person's key (or a server from before machine keys, which reports no kind).
  if (me.key?.kind !== "machine") {
    const identity: LocalIdentity = {
      ...base,
      keyKind: "user",
      // Placeholder only: a user-kind key identity borrows identity.json's keypair.
      keys: { publicKey: "", secretKey: "" },
      registered: true
    };
    writeKeyIdentity(identity, file);
    return { identity, file, registeredNow: false };
  }

  let keys = existing?.keys?.secretKey ? existing.keys : await generateIdentityKeyPair();
  const serverKey = me.user.publicKey;
  let registeredNow = false;
  if (serverKey && serverKey !== keys.publicKey && !options.reregister) {
    throw new ApiKeyAuthError(
      `The machine key "${me.key.name}" already registered an identity from another machine (or a lost ${file}). ` +
        "Its vault grants are sealed to that identity. If this box is rebuilt between runs (an agent sandbox, " +
        "an ephemeral CI runner), store that identity's `logicsrc teams key` output as LOGICSRC_IDENTITY_KEY instead of a file. " +
        "To move the key here for good, run: " +
        "logicsrc login --api-key <key> --reregister   (this drops its grants; grant it again afterwards)."
    );
  }
  // An identity from before post-quantum keys gains one here. It is written to
  // disk BEFORE the server learns the public half: a grant sealed to a key whose
  // secret was lost in a crash could never be opened.
  // An X-Wing (ML-KEM-768) key from CLI 0.19 moves to ML-KEM-1024 the same way,
  // keeping its X-Wing seed so grants still in the pq1 wrap keep opening.
  if (needsPqUpgrade(keys)) {
    keys = await upgradePqKeys(keys);
    writeKeyIdentity({ ...base, keyKind: "machine", team: me.key.team ?? undefined, keys, registered: Boolean(existing?.registered) }, file);
  }
  let pqRegistered = Boolean(keys.pqPublicKey && me.user.pqPublicKey === keys.pqPublicKey);
  if (serverKey !== keys.publicKey || !pqRegistered) {
    const reply = await client.uploadPublicKey(keys.publicKey, keys.pqPublicKey);
    registeredNow = serverKey !== keys.publicKey;
    // A server from before post-quantum keys ignores the field and echoes nothing.
    pqRegistered = Boolean(keys.pqPublicKey && reply.pqPublicKey === keys.pqPublicKey);
  }

  const identity: LocalIdentity = {
    ...base,
    keyKind: "machine",
    team: me.key.team ?? undefined,
    keys,
    registered: true,
    pqRegistered
  };
  writeKeyIdentity(identity, file);
  return { identity, file, registeredNow };
}

type Me = Awaited<ReturnType<TeamClient["me"]>>;

async function fetchMe(client: TeamClient, token: string, apiUrl: string): Promise<Me> {
  try {
    return await client.me();
  } catch (error) {
    if (error instanceof TeamApiError && error.status === 401) {
      throw new ApiKeyAuthError(`The API key ${token.slice(0, 12)}… was refused by ${apiUrl}: it is invalid, revoked, or expired.`);
    }
    throw error;
  }
}

/** Full keypair from the portable secret: public halves derived, never generated. */
export async function keysFromIdentitySecret(raw: string): Promise<IdentityKeyPair> {
  const secrets = parseIdentitySecret(raw);
  return {
    ...secrets,
    publicKey: await publicKeyForSecret(secrets.secretKey),
    ...(secrets.pqSecretKey ? { pqPublicKey: await pqPublicKeyForSecret(secrets.pqSecretKey) } : {})
  };
}

/** The key file of an env identity holds no secret: only what the server already knows. */
function publicHalves(keys: IdentityKeyPair): IdentityKeyPair {
  return { publicKey: keys.publicKey, secretKey: "", ...(keys.pqPublicKey ? { pqPublicKey: keys.pqPublicKey } : {}) };
}

/**
 * ensureApiKeyIdentity for an identity supplied as LOGICSRC_IDENTITY_KEY.
 *
 * Built for a box that loses its files between runs. The rules that make a
 * repeat on every fresh sandbox safe (idempotent, never orphaning a grant,
 * never piling up keys):
 *  - no keypair is generated and no post-quantum key is added: the identity is
 *    exactly what the secret store holds, the same on every run;
 *  - a key the server already holds is never replaced by a different one
 *    (that is what drops grants), unless --reregister is asked for;
 *  - only public halves are written to disk.
 */
async function ensureEnvKeyIdentity(
  token: string,
  identityKey: string,
  file: string,
  existing: LocalIdentity | undefined,
  apiUrl: string,
  options: EnsureApiKeyOptions
): Promise<EnsuredApiKey> {
  let keys: IdentityKeyPair;
  try {
    keys = await keysFromIdentitySecret(identityKey);
  } catch (error) {
    throw new ApiKeyAuthError(`LOGICSRC_IDENTITY_KEY is not a usable identity key: ${error instanceof Error ? error.message : String(error)}`);
  }
  const pqUpgradeNeeded = needsPqUpgrade(keys);
  const sameKeys = (stored: LocalIdentity | undefined) =>
    stored?.keys?.publicKey === keys.publicKey && (stored.keys.pqPublicKey ?? "") === (keys.pqPublicKey ?? "");

  if (
    existing?.registered &&
    existing.keySource === "env" &&
    existing.apiUrl === apiUrl &&
    !options.reregister &&
    sameKeys(existing) &&
    (existing.keyKind === "user" || existing.pqRegistered || !keys.pqPublicKey)
  ) {
    if (options.persistToken && existing.apiToken !== token) {
      const next = { ...existing, apiToken: token };
      writeKeyIdentity(next, file);
      return { identity: next, file, registeredNow: false };
    }
    return { identity: existing, file, registeredNow: false };
  }

  const client = new TeamClient({ apiUrl, token });
  const me = await fetchMe(client, token, apiUrl);
  const now = new Date().toISOString();
  const base = {
    apiUrl,
    email: me.user.email ?? undefined,
    userId: me.user.id,
    keyId: me.key?.id,
    keyName: me.key?.name,
    keySource: "env" as const,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(options.persistToken ? { apiToken: token } : {})
  };

  if (me.key?.kind !== "machine") {
    // A person's key: the identity must be the one their account registered.
    if (me.user.publicKey !== keys.publicKey) {
      throw new ApiKeyAuthError(
        `LOGICSRC_IDENTITY_KEY is not the identity registered for ${me.user.email ?? "this account"}` +
          (me.user.publicKey ? "" : " (it has none yet: run logicsrc login once on a machine that keeps its files)") +
          ". Store the output of `logicsrc teams key` from the machine that holds it."
      );
    }
    const identity: LocalIdentity = { ...base, keyKind: "user", keys: publicHalves(keys), registered: true };
    writeKeyIdentity(identity, file);
    return { identity, file, registeredNow: false, pqUpgradeNeeded };
  }

  const serverKey = me.user.publicKey;
  const serverPq = me.user.pqPublicKey ?? null;
  if (serverKey && serverKey !== keys.publicKey && !options.reregister) {
    throw new ApiKeyAuthError(
      `LOGICSRC_IDENTITY_KEY is not the identity registered for machine key "${me.key.name}"; its vault grants are sealed to that one. ` +
        "Store the `logicsrc teams key` output from the run that registered it, or (dropping its grants) logicsrc login --api-key <key> --reregister."
    );
  }
  // Same X25519 key: never swap a post-quantum key the server holds for a
  // different (or no) one. The server drops every grant sealed to the old one.
  if (serverKey === keys.publicKey && !options.reregister && serverPq && serverPq !== (keys.pqPublicKey ?? null)) {
    throw new ApiKeyAuthError(
      `Machine key "${me.key.name}" has a different post-quantum key registered (${pqPublicKeyKind(serverPq) ?? "unknown"}) than LOGICSRC_IDENTITY_KEY holds. ` +
        "Store the full key, all dot-separated parts, from the run that registered it. Replacing it drops the grants sealed to it: " +
        "logicsrc login --api-key <key> --reregister, then grant the key again."
    );
  }

  let registeredNow = false;
  let pqRegistered = Boolean(keys.pqPublicKey && serverPq === keys.pqPublicKey);
  const pqToSend = keys.pqPublicKey && !pqRegistered ? keys.pqPublicKey : undefined;
  if (serverKey !== keys.publicKey || pqToSend) {
    const reply = await client.uploadPublicKey(keys.publicKey, pqToSend);
    registeredNow = serverKey !== keys.publicKey;
    pqRegistered = Boolean(keys.pqPublicKey && reply.pqPublicKey === keys.pqPublicKey);
  }

  const identity: LocalIdentity = {
    ...base,
    keyKind: "machine",
    team: me.key.team ?? undefined,
    keys: publicHalves(keys),
    registered: true,
    pqRegistered
  };
  writeKeyIdentity(identity, file);
  return { identity, file, registeredNow, pqUpgradeNeeded };
}

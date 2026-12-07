import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { generateIdentityKeyPair, publicKeyForSecret, type IdentityKeyPair } from "./crypto.js";

/**
 * Local, machine-bound member identity for team credential sharing.
 *
 * Stored at `$LOGICSRC_HOME/identity.json` (default `~/.config/logicsrc/identity.json`),
 * mode 0600 — it holds the member's X25519 SECRET key and the server API token.
 * The secret key never leaves this file; only the public key is uploaded.
 */
export interface LocalIdentity {
  /** Server base URL this identity is registered against. */
  apiUrl: string;
  /** The member's email (their team-membership handle). */
  email?: string;
  /** Server-assigned user id, once logged in. */
  userId?: string;
  /** Opaque bearer token for the credshare API. */
  apiToken?: string;
  /** X25519 identity keypair (base64). */
  keys: IdentityKeyPair;
  createdAt: string;
  updatedAt: string;
  /**
   * Set on an API-key identity (keys/<prefix>.json): what kind of key it is.
   * A "machine" identity holds the machine's OWN keypair, registered on the
   * key; a "user" one holds no keypair and borrows this machine's identity.json.
   */
  keyKind?: "user" | "machine";
  keyId?: string;
  keyName?: string;
  /** Machine keys: the one team the key is scoped to. */
  team?: string;
  /** The public key is on the server, so no command needs to register it again. */
  registered?: boolean;
  /** The post-quantum public key is on the server too. */
  pqRegistered?: boolean;
  /** An ML-KEM-1024 upgrade registered the new key but has not re-sealed every grant yet. */
  pqResealPending?: boolean;
  /**
   * "env": the secret keys come from `LOGICSRC_IDENTITY_KEY` on every run and
   * this file holds only the public halves. For agents and CI whose disk does
   * not survive between runs: the identity lives in the platform's secret store.
   */
  keySource?: "env";
}

/**
 * The one logicsrc directory for this user, on this machine.
 *
 * `$LOGICSRC_HOME`, else `$XDG_CONFIG_HOME/logicsrc`, else
 * `~/.config/logicsrc`. Never anything derived from the working directory:
 * there is a single identity and a single vault per user, and a path that
 * moves when you `cd` gives you one of each per directory you happened to be
 * standing in — which is how a machine ends up with a `.logicsrc/` inside
 * unrelated git repos, holding a directory called `credentials/vault`.
 *
 * A previous install kept this at `~/.logicsrc`. That directory holds the
 * X25519 secret key, so it is moved rather than abandoned — losing it means
 * losing access to every team vault the member was ever given.
 */
export function logicsrcHome(): string {
  if (process.env.LOGICSRC_HOME) {
    return resolve(process.env.LOGICSRC_HOME);
  }
  const configHome = process.env.XDG_CONFIG_HOME
    ? resolve(process.env.XDG_CONFIG_HOME)
    : join(homedir(), ".config");
  const home = join(configHome, "logicsrc");
  migrateLegacyHome(home);
  return home;
}

/** Where this lived before the move, kept only to be migrated away from. */
export function legacyLogicsrcHome(): string {
  return join(homedir(), ".logicsrc");
}

/**
 * Move `~/.logicsrc` to the config dir, once, if the new one is not there yet.
 *
 * Deliberately a move and not a copy: two directories both claiming to be the
 * identity is the state where a login writes to one and a read finds the
 * other. If it cannot be moved the failure is named on stderr rather than
 * swallowed, because the alternative is a member silently logged out with a
 * secret key still sitting somewhere they were not told about.
 */
function migrateLegacyHome(target: string): void {
  const legacy = legacyLogicsrcHome();
  if (legacy === target || existsSync(target) || !existsSync(legacy)) {
    return;
  }
  try {
    mkdirSync(dirname(target), { recursive: true });
    renameSync(legacy, target);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    process.emitWarning(
      `logicsrc: could not move ${legacy} to ${target} (${why}). ` +
        `Move it by hand — it holds your identity key.`
    );
  }
}

export function identityPath(): string {
  return process.env.LOGICSRC_IDENTITY_FILE
    ? resolve(process.env.LOGICSRC_IDENTITY_FILE)
    : join(logicsrcHome(), "identity.json");
}

/**
 * Where `logicsrc login` goes when nothing else is configured.
 *
 * This is the credentials app (apps/pwa) on its own hostname, which is what
 * actually serves the CLI routes — /cli/device/code, /cli/device/token,
 * /cli/authorize, /cli/token and /api/me (see apps/pwa/src/routes/cli.mjs).
 *
 * NOT the apex: logicsrc.com runs the marketing app, so every one of those
 * paths 404s there. The apex can forward them (see the rewrites in
 * apps/logicsrc-web/next.config.ts), but pointing straight at the host that
 * serves them needs no proxy hop and no deploy of a second service to work.
 */
export const DEFAULT_API_URL = "https://app.logicsrc.com";

/** An explicitly configured API origin, if any. `LOGICSRC_API` is the documented one. */
export function envApiUrl(): string | undefined {
  return (
    process.env.LOGICSRC_API ||
    process.env.LOGICSRC_API_URL ||
    // Legacy: CommandBoard is a different service, so this is the last resort.
    process.env.COMMANDBOARD_API_URL ||
    undefined
  );
}

export function defaultApiUrl(): string {
  return envApiUrl() || DEFAULT_API_URL;
}

/**
 * Resolve the API origin for a command: an explicit `--api-url` wins, then the
 * environment, then whatever a *logged-in* identity was registered against.
 * A stored URL from an identity that never completed login is ignored — that
 * is how machines got stuck pointing at a dev `localhost` server.
 */
export function resolveApiUrl(identity?: Pick<LocalIdentity, "apiUrl" | "apiToken">, override?: string): string {
  const stored = identity?.apiToken ? identity.apiUrl : undefined;
  return (override || envApiUrl() || stored || DEFAULT_API_URL).replace(/\/+$/, "");
}

function writeSecure(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  // Ensure 0600 even if the file already existed with looser perms.
  chmodSync(file, 0o600);
}

export function readIdentity(file = identityPath()): LocalIdentity | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  return JSON.parse(readFileSync(file, "utf8")) as LocalIdentity;
}

/**
 * Load the local identity, creating a fresh keypair on first use. Callers still
 * need to `logicsrc login` to attach an email/token, but the keypair exists
 * immediately so the public key can be uploaded during login.
 */
export async function loadOrCreateIdentity(file = identityPath()): Promise<LocalIdentity> {
  const existing = readIdentity(file);
  if (existing?.keys?.secretKey) {
    return existing;
  }
  const now = new Date().toISOString();
  const identity: LocalIdentity = {
    apiUrl: defaultApiUrl(),
    keys: await generateIdentityKeyPair(),
    createdAt: now,
    updatedAt: now
  };
  writeSecure(file, identity);
  return identity;
}

export function saveIdentity(identity: LocalIdentity, file = identityPath()): void {
  writeSecure(file, { ...identity, updatedAt: new Date().toISOString() });
}

/** Update fields on the stored identity, creating the keypair if absent. */
export async function updateIdentity(
  patch: Partial<Omit<LocalIdentity, "keys" | "createdAt">>,
  file = identityPath()
): Promise<LocalIdentity> {
  const current = await loadOrCreateIdentity(file);
  const next: LocalIdentity = { ...current, ...patch, updatedAt: new Date().toISOString() };
  writeSecure(file, next);
  return next;
}

/** `LOGICSRC_API_KEY`, the headless credential for deploy boxes and CI. */
export function envApiKey(): string | undefined {
  const value = process.env.LOGICSRC_API_KEY?.trim();
  return value ? value : undefined;
}

/**
 * `LOGICSRC_IDENTITY_KEY`: an identity's secret keys in the portable form
 * `logicsrc teams key` prints (`<x25519>[.<ml-kem-1024>[.<x-wing>]]`).
 *
 * Set beside `LOGICSRC_API_KEY` on a box whose files do not survive (an agent
 * sandbox rebuilt on every wake, an ephemeral CI runner), so the same identity
 * comes back each run instead of a new keypair that orphans every grant.
 */
export function envIdentityKey(): string | undefined {
  const value = process.env.LOGICSRC_IDENTITY_KEY?.trim();
  return value ? value : undefined;
}

/**
 * Read the portable identity secret back (also accepts a whole identity.json).
 * Shape-checked, not verified: callers derive the public keys and compare.
 */
export function parseIdentitySecret(raw: string): { secretKey: string; pqSecretKey?: string; legacyPqSecretKey?: string } {
  let text = raw.trim();
  let extra: string[] = [];
  if (text.startsWith("{")) {
    type K = { secretKey?: string; pqSecretKey?: string; legacyPqSecretKey?: string };
    const parsed = JSON.parse(text) as { keys?: K } & K;
    const keys = parsed.keys ?? parsed;
    text = keys.secretKey ?? "";
    extra = [keys.pqSecretKey, keys.legacyPqSecretKey].filter((v): v is string => Boolean(v));
  } else if (text.includes(".")) {
    const [a, ...rest] = text.split(".");
    if (rest.length > 2) throw new Error("That is not an identity key (too many parts).");
    text = a ?? "";
    extra = rest;
  }
  const x25519 = /^[A-Za-z0-9+/]{43}=$/;
  if (!x25519.test(text)) throw new Error("That is not a base64 X25519 secret key.");
  // Post-quantum parts are told apart by length: 64 bytes is an ML-KEM-1024
  // seed, 32 bytes the older X-Wing seed.
  let mlkem: string | undefined;
  let xwing: string | undefined;
  for (const part of extra) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(part)) throw new Error("The post-quantum half of that identity key is malformed.");
    const n = Buffer.from(part, "base64").length;
    if (n === 64 && !mlkem) mlkem = part;
    else if (n === 32 && !xwing) xwing = part;
    else throw new Error("The post-quantum half of that identity key is malformed.");
  }
  if (mlkem) return { secretKey: text, pqSecretKey: mlkem, ...(xwing ? { legacyPqSecretKey: xwing } : {}) };
  return { secretKey: text, ...(xwing ? { pqSecretKey: xwing } : {}) };
}

/** Put the secrets from LOGICSRC_IDENTITY_KEY back beside the public halves an "env" key file holds. */
function withEnvSecrets(stored: LocalIdentity): LocalIdentity {
  const raw = envIdentityKey();
  if (!raw) {
    throw new Error(
      "This API key's identity is kept in LOGICSRC_IDENTITY_KEY, which is not set. Set it to the key you stored " +
        "(the output of `logicsrc teams key` from the first run)."
    );
  }
  const secrets = parseIdentitySecret(raw);
  return { ...stored, keys: { ...stored.keys, ...secrets } };
}

/** The display prefix the server stores for a key (and names its identity file after). */
export function apiKeyPrefix(token: string): string {
  return token.slice(0, 12);
}

/** Where an API key's own identity lives: `<home>/keys/<prefix>.json`, mode 0600. */
export function keyIdentityPath(token: string): string {
  const prefix = apiKeyPrefix(token).replace(/[^A-Za-z0-9_-]/g, "_");
  return join(logicsrcHome(), "keys", `${prefix}.json`);
}

/** Set by `logicsrc login --api-key`: which key identity commands use when no env key is set. */
export function activeKeyPath(): string {
  return join(logicsrcHome(), "active-key.json");
}

export function readActiveKeyIdentity(): LocalIdentity | undefined {
  const pointer = activeKeyPath();
  if (!existsSync(pointer)) return undefined;
  try {
    const { file } = JSON.parse(readFileSync(pointer, "utf8")) as { file?: string };
    return file ? readIdentity(file) : undefined;
  } catch {
    return undefined;
  }
}

export function writeKeyIdentity(identity: LocalIdentity, file: string): void {
  writeSecure(file, { ...identity, updatedAt: new Date().toISOString() });
}

export function setActiveKey(file: string): void {
  writeSecure(activeKeyPath(), { file });
}

/**
 * Turn an API-key identity file into what commands authenticate with.
 * A user key borrows this machine's identity.json keypair (it acts as the
 * person); a machine key carries its own.
 */
function fromKeyIdentity(stored: LocalIdentity, token: string): LocalIdentity & { apiToken: string; email: string } {
  if (stored.keySource === "env") {
    return { ...withEnvSecrets(stored), apiToken: token, email: stored.email ?? "" };
  }
  if (stored.keyKind === "user") {
    const own = readIdentity();
    if (!own?.keys?.secretKey) {
      throw new Error("This API key acts as a person, and this machine has no identity key. Run: logicsrc login");
    }
    return { ...own, apiUrl: stored.apiUrl, apiToken: token, email: stored.email ?? own.email ?? "" };
  }
  return { ...stored, apiToken: token, email: stored.email ?? "" };
}

/**
 * Require a logged-in identity (token present), or throw with guidance.
 *
 * Precedence: `LOGICSRC_API_KEY` (headless), then a key chosen with
 * `logicsrc login --api-key`, then the person's own `logicsrc login`. The CLI
 * prepares an API-key identity before any command runs (ensureApiKeyIdentity),
 * so reading it here stays synchronous.
 */
export function requireAuth(file = identityPath()): LocalIdentity & { apiToken: string; email: string } {
  const token = file === identityPath() ? envApiKey() : undefined;
  if (token) {
    const stored = readIdentity(keyIdentityPath(token));
    if (!stored) {
      throw new Error("LOGICSRC_API_KEY is set but its identity is not prepared yet. Run any logicsrc command with it once (e.g. logicsrc whoami).");
    }
    return fromKeyIdentity(stored, token);
  }
  if (file === identityPath()) {
    const active = readActiveKeyIdentity();
    if (active?.apiToken) return fromKeyIdentity(active, active.apiToken);
  }
  const identity = readIdentity(file);
  if (!identity?.apiToken || !identity.email) {
    throw new Error('Not logged in. Run "logicsrc login" first.');
  }
  return identity as LocalIdentity & { apiToken: string; email: string };
}

/** Sanity-check that a stored identity's public key matches its secret key. */
export async function verifyIdentityIntegrity(identity: LocalIdentity): Promise<boolean> {
  const derived = await publicKeyForSecret(identity.keys.secretKey);
  return derived === identity.keys.publicKey;
}

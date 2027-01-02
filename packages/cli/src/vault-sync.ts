import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { homedir } from "node:os";
import { EmailRecoveryError } from "@logicsrc/opencreds";
import type {
  EmailRecoveryClient,
  EmailRecoveryStatus,
  Envelope,
  EscrowEnrollment,
  EscrowMaterial,
  RemoteItem,
  RemoteVault,
  SyncRemote,
  VaultMeta,
  VaultStore,
} from "@logicsrc/opencreds";
import { readIdentity, resolveApiUrl } from "@logicsrc/plugin-credential-sharing";

/**
 * `logicsrc vault` syncs to the logged-in account (apps/pwa /api/opencreds),
 * so the personal vault survives the machine and follows you to the next one.
 *
 * Only the default vault syncs. A vault opened with --home or OPENCREDS_HOME is
 * a second vault (a test, a scratch copy), and the account holds one; letting
 * it sync would replace the real one. LOGICSRC_VAULT_SYNC=on opts such a vault
 * in, =off turns sync off everywhere.
 */
export function defaultVaultDir(): string {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "logicsrc", "opencreds");
}

export function accountRemoteFor(store: VaultStore): SyncRemote | undefined {
  const setting = (process.env.LOGICSRC_VAULT_SYNC || "").toLowerCase();
  if (setting === "off" || setting === "0" || setting === "false") return undefined;
  if (setting !== "on" && resolve(store.baseDir) !== resolve(defaultVaultDir())) return undefined;
  const identity = readIdentity();
  if (!identity?.apiToken) return undefined;
  return createAccountRemote(resolveApiUrl(identity), identity.apiToken, identity.email);
}

const gzipAsync = promisify(gzip);
/** Above this a body is worth compressing. */
const GZIP_FROM = 64 * 1024;
/** A whole vault in one request, on a slow uplink. */
const TRANSFER_TIMEOUT_MS = 300_000;
/** What a server from before whole-vault pushes accepts. */
const SMALL_PUSH = 200;

class HttpError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
    super(message);
  }
}

export function createAccountRemote(apiUrl: string, token: string, email?: string): SyncRemote {
  const base = apiUrl.replace(/\/+$/, "");
  const host = (() => {
    try {
      return new URL(base).host;
    } catch {
      return base;
    }
  })();

  async function call(method: string, path: string, body?: unknown, ok: number[] = [], timeoutMs = 15_000): Promise<{ status: number; body: Record<string, unknown> }> {
    const text = body ? JSON.stringify(body) : undefined;
    const packed = text && text.length >= GZIP_FROM ? new Uint8Array(await gzipAsync(text)) : undefined;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(text ? { "content-type": "application/json" } : {}),
        ...(packed ? { "content-encoding": "gzip" } : {}),
      },
      body: packed ?? text,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && !ok.includes(res.status)) {
      throw new HttpError(String(json.error || `${host} answered HTTP ${res.status}`), res.status, json);
    }
    return { status: res.status, body: json };
  }

  return {
    label: email ? `${host} (${email})` : host,

    async getVault() {
      const { status, body } = await call("GET", "/api/opencreds/vault", undefined, [404]);
      return status === 404 ? null : (body.vault as RemoteVault);
    },

    async putMeta(meta: VaultMeta, baseRevision: number) {
      const { status, body } = await call("PUT", "/api/opencreds/vault/meta", { meta, baseRevision }, [409]);
      return status === 409 ? { ok: false, vault: (body.vault as RemoteVault) ?? null } : { ok: true, revision: Number(body.revision) };
    },

    async putFolders(blob: { ciphertext: string; iv: string }, baseRevision: number) {
      const { status, body } = await call("PUT", "/api/opencreds/vault/folders", { ...blob, baseRevision }, [409]);
      return status === 409 ? { ok: false, vault: (body.vault as RemoteVault) ?? null } : { ok: true, revision: Number(body.revision) };
    },

    async listItems(since: number) {
      const { body } = await call("GET", `/api/opencreds/items?since=${since}`, undefined, [], TRANSFER_TIMEOUT_MS);
      return { items: body.items as RemoteItem[], cursor: Number(body.cursor) };
    },

    async putItems(changes: Array<{ id: string; envelope: Envelope | null; baseRevision: number }>) {
      const { status, body } = await call("PUT", "/api/opencreds/items", { changes }, [413], TRANSFER_TIMEOUT_MS);
      if (status === 413) {
        // An older server, or a proxy with a smaller cap: send it in pieces.
        if (changes.length <= SMALL_PUSH) throw new HttpError(String(body.error || "The push is too large for the server."), status, body);
        const all: Awaited<ReturnType<SyncRemote["putItems"]>> = { applied: [], conflicts: [] };
        for (let i = 0; i < changes.length; i += SMALL_PUSH) {
          const part = await this.putItems(changes.slice(i, i + SMALL_PUSH));
          all.applied.push(...part.applied);
          all.conflicts.push(...part.conflicts);
        }
        return all;
      }
      return {
        applied: body.applied as Array<{ id: string; revision: number; seq: number }>,
        conflicts: body.conflicts as RemoteItem[],
      };
    },

    async reset() {
      await call("DELETE", "/api/opencreds/vault");
    },
  };
}

/**
 * Email recovery for the personal vault (`logicsrc vault recovery …`,
 * `logicsrc vault recover --email`): apps/pwa /api/opencreds/recovery.
 *
 * Same scope rule as sync: it protects the account's vault, so a --home vault
 * gets it only with LOGICSRC_VAULT_SYNC=on. Turning sync off does not turn
 * recovery off; the two are independent.
 */
export function accountRecoveryFor(store: VaultStore): EmailRecoveryClient | undefined {
  const setting = (process.env.LOGICSRC_VAULT_SYNC || "").toLowerCase();
  if (setting !== "on" && resolve(store.baseDir) !== resolve(defaultVaultDir())) return undefined;
  const identity = readIdentity();
  if (!identity?.apiToken) return undefined;
  return createRecoveryClient(resolveApiUrl(identity), identity.apiToken, identity.email);
}

export function createRecoveryClient(
  apiUrl: string,
  token: string,
  email?: string,
  fetchImpl: typeof fetch = fetch,
): EmailRecoveryClient {
  const base = apiUrl.replace(/\/+$/, "");
  const host = (() => {
    try {
      return new URL(base).host;
    } catch {
      return base;
    }
  })();

  async function call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await fetchImpl(`${base}/api/opencreds/recovery${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new EmailRecoveryError(
        String(json.error || `${host} answered HTTP ${res.status}`),
        res.status,
        typeof json.code === "string" ? json.code : undefined,
        typeof json.checkoutUrl === "string" ? json.checkoutUrl : undefined,
      );
    }
    return json;
  }

  return {
    label: email ? `${host} (${email})` : host,
    async status() {
      return (await call("GET", "")) as unknown as EmailRecoveryStatus;
    },
    async checkout() {
      const body = await call("POST", "/checkout");
      return { url: String(body.url), priceUsd: Number(body.priceUsd) };
    },
    async enroll(payload: EscrowEnrollment) {
      const body = await call("POST", "/enroll", payload);
      return { enrolled: Boolean(body.enrolled), email: String(body.email ?? ""), assisted: body.assisted === true };
    },
    async start() {
      const body = await call("POST", "/start");
      return { sent: Boolean(body.sent), email: typeof body.email === "string" ? body.email : undefined };
    },
    async claim(code: string, stepupId?: string) {
      return (await call("POST", "/claim", stepupId ? { code, stepup: stepupId } : { code })) as unknown as EscrowMaterial;
    },
    async stepup() {
      const body = await call("POST", "/stepup");
      return { id: String(body.id), url: String(body.url), expiresIn: Number(body.expiresIn) || 600 };
    },
    async stepupStatus(id: string) {
      const body = await call("GET", `/stepup/${encodeURIComponent(id)}`);
      return { status: String(body.status), method: typeof body.method === "string" ? body.method : null };
    },
    async disable() {
      const body = await call("DELETE", "");
      return { disabled: Boolean(body.disabled) };
    },
  };
}

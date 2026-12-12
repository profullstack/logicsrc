/**
 * Local post-quantum policy for vault grants: the minimum wrap a grant may use.
 *
 * The recipient keys a client seals to come from the server, so the wrap it
 * picks (pq2 ML-KEM-1024, pq1 X-Wing/ML-KEM-768, or the plain X25519 box) is
 * whatever the server offered. A server that offers a member's old X-Wing key,
 * or no post-quantum key at all, would get a weaker grant that still opens
 * fine. The floor therefore comes from local state only, never from the key
 * the server just returned:
 *
 * - LOGICSRC_PQ_MIN (mlkem1024 | pq2 | 2, xwing | pq1 | 1): a fixed floor for
 *   every seal and every unwrap on this machine.
 * - Pins: once this machine has sealed to (or holds) an identity with an
 *   ML-KEM-1024 key, it never seals to that X25519 identity with less. Pins only
 *   ratchet up, so a later offer of 768 or nothing cannot lower them. The server
 *   enforces the same rule on /keys/pq (only X-Wing -> ML-KEM-1024); the pin
 *   makes it hold even when the server does not.
 *
 * The same floor is checked where a grant is opened (unwrapVaultKey), so a
 * grant below it is refused there too, not only where grants are sealed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 2 = ML-KEM-1024 hybrid (pq2), 1 = X-Wing hybrid (pq1), 0 = plain X25519 sealed box. */
export type PqLevel = 0 | 1 | 2;

/** Remembers the highest post-quantum level seen per X25519 identity public key. */
export interface PqPinStore {
  get(identityPublicKey: string): PqLevel;
  /** Raise the pin (never lowers it). */
  raise(identityPublicKey: string, level: PqLevel): void;
}

/** An in-memory pin store (the default: pins hold for this process). */
export function memoryPinStore(): PqPinStore {
  const pins = new Map<string, PqLevel>();
  return {
    get: (k) => pins.get(k) ?? 0,
    raise: (k, level) => {
      if (level > (pins.get(k) ?? 0)) pins.set(k, level);
    }
  };
}

/** A pin store kept in a JSON file ({ "<x25519 public key>": 2 }), written 0600. */
export function filePinStore(path: string): PqPinStore {
  let pins: Record<string, PqLevel> | null = null;
  const load = (): Record<string, PqLevel> => {
    if (pins) return pins;
    try {
      pins = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, PqLevel>) : {};
    } catch {
      // A damaged pin file must not silently become "no pins": refuse until it is fixed.
      throw new Error(`The post-quantum pin file ${path} is unreadable. Fix or remove it, then run the command again.`);
    }
    return pins;
  };
  return {
    get: (k) => {
      const v = load()[k];
      return v === 1 || v === 2 ? v : 0;
    },
    raise: (k, level) => {
      const all = load();
      if (level <= (all[k] ?? 0)) return;
      all[k] = level;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, path);
    }
  };
}

let store: PqPinStore = memoryPinStore();

/** Install the pin store (the CLI uses a file under its config home). */
export function setPqPinStore(next: PqPinStore): void {
  store = next;
}

export function pqPinStore(): PqPinStore {
  return store;
}

/** The fixed floor from LOGICSRC_PQ_MIN (0 when unset). */
export function pqFloorFromEnv(env: NodeJS.ProcessEnv = process.env): PqLevel {
  const v = (env.LOGICSRC_PQ_MIN ?? "").trim().toLowerCase();
  if (!v || v === "0" || v === "none" || v === "classical" || v === "off") return 0;
  if (v === "2" || v === "pq2" || v === "mlkem1024" || v === "ml-kem-1024") return 2;
  if (v === "1" || v === "pq1" || v === "xwing" || v === "x-wing" || v === "ml-kem-768") return 1;
  throw new Error(`LOGICSRC_PQ_MIN=${env.LOGICSRC_PQ_MIN} is not a known floor (use mlkem1024, xwing or none).`);
}

const NAMES: Record<PqLevel, string> = { 2: "ML-KEM-1024 (pq2)", 1: "X-Wing/ML-KEM-768 (pq1)", 0: "classical X25519 only" };
export const pqLevelName = (level: PqLevel): string => NAMES[level];

/** Thrown when a grant would be sealed, or was found, below the local post-quantum floor. */
export class PqDowngradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PqDowngradeError";
  }
}

/** The floor for sealing to this identity: the env floor or its pin, whichever is higher. */
export function sealFloor(identityPublicKey: string): PqLevel {
  return Math.max(pqFloorFromEnv(), store.get(identityPublicKey)) as PqLevel;
}

const SELF = "self:";

/**
 * The floor for opening a grant with this identity: the env floor, or this
 * identity's own pin. The own pin is raised only once every grant it holds
 * has been re-sealed and verified as pq2 (`teams pq-upgrade` and the automatic
 * upgrade), so a legacy pq1 or classical grant from before that keeps opening
 * and an upgrade is never locked out of its own vaults. After it, a grant
 * below pq2 is refused: it can only be a stale granter or a downgrade.
 */
export function unwrapFloor(identityPublicKey: string): PqLevel {
  return Math.max(pqFloorFromEnv(), store.get(SELF + identityPublicKey)) as PqLevel;
}

/** Pin this identity's own grants at a level (call after a verified full re-seal). */
export function raiseSelfPin(identityPublicKey: string, level: PqLevel): void {
  store.raise(SELF + identityPublicKey, level);
}

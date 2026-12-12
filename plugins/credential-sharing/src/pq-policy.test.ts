// The post-quantum floor comes from local policy, never from the key the server
// just offered, and it is enforced where grants are opened as well as sealed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

import { generateIdentityKeyPair, generateVaultKey, pqWrapVersion, unwrapVaultKey, upgradePqKeys, wrapVaultKey, type IdentityKeyPair } from "./crypto.js";
import { PqDowngradeError, filePinStore, memoryPinStore, pqFloorFromEnv, raiseSelfPin, setPqPinStore } from "./pq-policy.js";

const sodiumXwing = async (): Promise<IdentityKeyPair> => {
  // An identity still on the 2026-12-04 X-Wing key (as in crypto-pq.test.ts).
  const loaded = createRequire(import.meta.url)("libsodium-wrappers") as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const na: any = (loaded as any).default ?? loaded;
  await na.ready;
  const base = await generateIdentityKeyPair();
  const xw = na.crypto_kem_xwing_keypair();
  return { publicKey: base.publicKey, secretKey: base.secretKey, pqPublicKey: Buffer.from(xw.publicKey).toString("base64"), pqSecretKey: Buffer.from(xw.privateKey).toString("base64") };
};

describe("post-quantum pins", () => {
  const saved = process.env.LOGICSRC_PQ_MIN;
  beforeEach(() => {
    setPqPinStore(memoryPinStore());
    delete process.env.LOGICSRC_PQ_MIN;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.LOGICSRC_PQ_MIN;
    else process.env.LOGICSRC_PQ_MIN = saved;
  });

  it("a member first seen with ML-KEM-1024 is never sealed to with 768 or classical afterwards", async () => {
    const legacy = await sodiumXwing();
    const upgraded = await upgradePqKeys(legacy);
    const dek = await generateVaultKey();
    expect(pqWrapVersion(await wrapVaultKey(dek, { publicKey: upgraded.publicKey, pqPublicKey: upgraded.pqPublicKey }))).toBe(2);
    // The server now offers the old X-Wing key, or none: both are downgrades.
    await expect(wrapVaultKey(dek, { publicKey: legacy.publicKey, pqPublicKey: legacy.pqPublicKey })).rejects.toBeInstanceOf(PqDowngradeError);
    await expect(wrapVaultKey(dek, { publicKey: legacy.publicKey, pqPublicKey: null })).rejects.toBeInstanceOf(PqDowngradeError);
    await expect(wrapVaultKey(dek, legacy.publicKey)).rejects.toBeInstanceOf(PqDowngradeError);
  });

  it("the pin is not whatever was agreed last: a first 768 offer does not cap a later 1024 one, and 768 never lowers it", async () => {
    const legacy = await sodiumXwing();
    const dek = await generateVaultKey();
    expect(pqWrapVersion(await wrapVaultKey(dek, { publicKey: legacy.publicKey, pqPublicKey: legacy.pqPublicKey }))).toBe(1);
    const upgraded = await upgradePqKeys(legacy);
    expect(pqWrapVersion(await wrapVaultKey(dek, { publicKey: upgraded.publicKey, pqPublicKey: upgraded.pqPublicKey }))).toBe(2);
    await expect(wrapVaultKey(dek, { publicKey: legacy.publicKey, pqPublicKey: legacy.pqPublicKey })).rejects.toBeInstanceOf(PqDowngradeError);
  });

  it("members who never had a post-quantum key still get classical grants", async () => {
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    expect(await unwrapVaultKey(await wrapVaultKey(dek, id.publicKey), id)).toBe(dek);
  });

  it("LOGICSRC_PQ_MIN is a fixed floor for sealing and for opening", async () => {
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    const classical = await wrapVaultKey(dek, id.publicKey);
    process.env.LOGICSRC_PQ_MIN = "mlkem1024";
    await expect(wrapVaultKey(dek, id.publicKey)).rejects.toBeInstanceOf(PqDowngradeError);
    await expect(unwrapVaultKey(classical, id)).rejects.toBeInstanceOf(PqDowngradeError);
    expect(await unwrapVaultKey(await wrapVaultKey(dek, id), id)).toBe(dek);
    // The server's identity challenge is a plain sealed box by design.
    expect(await unwrapVaultKey(classical, id, { enforcePqFloor: false })).toBe(dek);
    process.env.LOGICSRC_PQ_MIN = "bogus";
    expect(() => pqFloorFromEnv()).toThrow(/not a known floor/);
  });

  it("after a verified full re-seal, a grant to this identity below pq2 is refused where it is opened", async () => {
    const legacy = await sodiumXwing();
    const me = await upgradePqKeys(legacy);
    const dek = await generateVaultKey();
    // Grants from before the upgrade (made in that order: pins only ratchet up).
    const classical = await wrapVaultKey(dek, me.publicKey);
    const pq1 = await wrapVaultKey(dek, { publicKey: legacy.publicKey, pqPublicKey: legacy.pqPublicKey });
    // Before the pin: legacy grants still open (an upgrade never locks itself out).
    expect(await unwrapVaultKey(pq1, me)).toBe(dek);
    expect(await unwrapVaultKey(classical, me)).toBe(dek);
    raiseSelfPin(me.publicKey, 2);
    await expect(unwrapVaultKey(pq1, me)).rejects.toBeInstanceOf(PqDowngradeError);
    await expect(unwrapVaultKey(classical, me)).rejects.toBeInstanceOf(PqDowngradeError);
    expect(await unwrapVaultKey(await wrapVaultKey(dek, me), me)).toBe(dek);
  });

  it("file pins persist across processes, only ratchet up, are 0600, and a damaged file refuses instead of forgetting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pq-pins-"));
    try {
      const path = join(dir, "pq-pins.json");
      const a = filePinStore(path);
      a.raise("K", 2);
      a.raise("K", 1);
      expect(filePinStore(path).get("K")).toBe(2);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ K: 2 });
      writeFileSync(path, "{not json");
      expect(() => filePinStore(path).get("K")).toThrow(/unreadable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

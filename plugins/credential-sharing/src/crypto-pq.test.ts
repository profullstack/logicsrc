// The post-quantum vault-key wrap: "pq2" (ML-KEM-1024), and the legacy "pq1" (X-Wing / ML-KEM-768) it replaced.
//
// What these pin down: a hybrid grant needs BOTH of the member's secret keys;
// every grant written before it still opens; and the browser's copy of the
// crypto (apps/pwa/public/identity-key.js) reads and writes the same bytes as
// this package, since a member's CLI and their browser share one identity.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  PQ_WRAP_PREFIX,
  PQ_WRAP_PREFIX_LEGACY,
  PqKeyMissingError,
  decryptValue,
  isCurrentPqWrap,
  needsPqUpgrade,
  pqWrapVersion,
  upgradePqKeys,
  generateIdentityKeyPair,
  generatePqKeyPair,
  generateVaultKey,
  isPqWrapped,
  pqPublicKeyForSecret,
  unwrapVaultKey,
  wrapVaultKey,
  type IdentityKeyPair
} from "./crypto.js";
import { planVaultRekey } from "./rekey.js";
import { memoryPinStore, setPqPinStore } from "./pq-policy.js";
import { encryptValue } from "./crypto.js";
import { fingerprintValue } from "./fingerprint.js";

const classicalOnly = (id: IdentityKeyPair): IdentityKeyPair => ({ publicKey: id.publicKey, secretKey: id.secretKey });

describe("post-quantum vault key wrap", () => {
  it("a new identity carries a post-quantum keypair that derives from its own secret", async () => {
    const id = await generateIdentityKeyPair();
    // ML-KEM-1024 (FIPS 203): 1568-byte public key, stored as its 64-byte seed.
    expect(Buffer.from(id.pqPublicKey!, "base64")).toHaveLength(1568);
    expect(Buffer.from(id.pqSecretKey!, "base64")).toHaveLength(64);
    expect(needsPqUpgrade(id)).toBe(false);
    expect(await pqPublicKeyForSecret(id.pqSecretKey!)).toBe(id.pqPublicKey);
    // Independent randomness: never a function of the X25519 secret.
    expect(id.pqSecretKey).not.toBe(id.secretKey);
  });

  it("wraps to a full identity in the hybrid form and opens with both secrets", async () => {
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    const wrapped = await wrapVaultKey(dek, id);
    expect(isPqWrapped(wrapped)).toBe(true);
    expect(wrapped.startsWith(PQ_WRAP_PREFIX)).toBe(true);
    expect(PQ_WRAP_PREFIX).toBe("pq2.");
    expect(pqWrapVersion(wrapped)).toBe(2);
    // ML-KEM-1024 ciphertext (1568) + nonce (24) + MAC (16) + sealed box (32 + 48).
    expect(Buffer.from(wrapped.slice(PQ_WRAP_PREFIX.length), "base64")).toHaveLength(1568 + 24 + 16 + 80);
    expect(await unwrapVaultKey(wrapped, id)).toBe(dek);
  });

  it("is randomized: the same key wrapped twice gives different bytes", async () => {
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    expect(await wrapVaultKey(dek, id)).not.toBe(await wrapVaultKey(dek, id));
  });

  it("still writes and opens the plain sealed box for a recipient with no post-quantum key", async () => {
    const id = classicalOnly(await generateIdentityKeyPair());
    const dek = await generateVaultKey();
    for (const recipient of [id.publicKey, { publicKey: id.publicKey }, { publicKey: id.publicKey, pqPublicKey: null }]) {
      const wrapped = await wrapVaultKey(dek, recipient);
      expect(isPqWrapped(wrapped)).toBe(false);
      expect(await unwrapVaultKey(wrapped, id)).toBe(dek);
    }
  });

  it("an upgraded identity still opens grants sealed before the upgrade", async () => {
    const before = classicalOnly(await generateIdentityKeyPair());
    const dek = await generateVaultKey();
    const legacy = await wrapVaultKey(dek, before.publicKey);
    const after: IdentityKeyPair = { ...before, ...(await generatePqKeyPair()) };
    expect(await unwrapVaultKey(legacy, after)).toBe(dek);
  });

  it("the X25519 secret alone cannot open a hybrid grant (what a quantum attacker would hold)", async () => {
    const id = await generateIdentityKeyPair();
    const wrapped = await wrapVaultKey(await generateVaultKey(), id);
    await expect(unwrapVaultKey(wrapped, classicalOnly(id))).rejects.toBeInstanceOf(PqKeyMissingError);
    // Nor with someone else's post-quantum secret beside the right X25519 one.
    const other = await generatePqKeyPair();
    await expect(unwrapVaultKey(wrapped, { ...classicalOnly(id), ...other })).rejects.toThrow();
  });

  it("the post-quantum secret alone cannot open it either", async () => {
    const id = await generateIdentityKeyPair();
    const stranger = await generateIdentityKeyPair();
    const wrapped = await wrapVaultKey(await generateVaultKey(), id);
    const pqOnly: IdentityKeyPair = { publicKey: stranger.publicKey, secretKey: stranger.secretKey, pqPublicKey: id.pqPublicKey, pqSecretKey: id.pqSecretKey };
    await expect(unwrapVaultKey(wrapped, pqOnly)).rejects.toThrow();
  });

  it("a server that substitutes its own post-quantum key learns nothing", async () => {
    const member = await generateIdentityKeyPair();
    const server = await generateIdentityKeyPair();
    // The granter was handed the member's real (pinned) X25519 key and the server's post-quantum key.
    const wrapped = await wrapVaultKey(await generateVaultKey(), { publicKey: member.publicKey, pqPublicKey: server.pqPublicKey });
    // The server strips the outer layer with its own secret, and is left with a box sealed to the member.
    await expect(unwrapVaultKey(wrapped, { ...server, publicKey: member.publicKey })).rejects.toThrow();
    await expect(unwrapVaultKey(wrapped, server)).rejects.toThrow();
  });

  it("rejects a tampered grant and a malformed recipient key", async () => {
    const id = await generateIdentityKeyPair();
    const wrapped = await wrapVaultKey(await generateVaultKey(), id);
    const raw = Buffer.from(wrapped.slice(PQ_WRAP_PREFIX.length), "base64");
    for (const at of [3, 1568 + 2, raw.length - 1]) {
      const bent = Buffer.from(raw);
      bent[at] ^= 1;
      await expect(unwrapVaultKey(PQ_WRAP_PREFIX + bent.toString("base64"), id)).rejects.toThrow();
    }
    await expect(unwrapVaultKey(PQ_WRAP_PREFIX + raw.subarray(0, 1000).toString("base64"), id)).rejects.toThrow(/Malformed/);
    await expect(wrapVaultKey(await generateVaultKey(), { publicKey: id.publicKey, pqPublicKey: id.publicKey })).rejects.toThrow(/malformed/);
  });

  it("a re-key seals hybrid to members who have a post-quantum key and plain to those who do not", async () => {
    const ann = await generateIdentityKeyPair();
    const bob = classicalOnly(await generateIdentityKeyPair());
    const box = await generateIdentityKeyPair();
    const oldDek = await generateVaultKey();
    const sealed = await encryptValue("s3cret", oldDek);
    const plan = await planVaultRekey({
      myWrappedDek: await wrapVaultKey(oldDek, ann.publicKey),
      identity: ann,
      secrets: [{ name: "API_KEY", ...sealed, fingerprint: fingerprintValue("s3cret") }],
      members: [
        { email: "ann@example.com", publicKey: ann.publicKey, pqPublicKey: ann.pqPublicKey, status: "active", hasAccess: true },
        { email: "bob@example.com", publicKey: bob.publicKey, pqPublicKey: null, status: "active", hasAccess: true }
      ],
      scope: "all",
      machineKeys: [{ keyId: "k1", name: "deploy", owner: "ann@example.com", publicKey: box.publicKey, pqPublicKey: box.pqPublicKey }]
    });
    const [annGrant, bobGrant] = plan.grants;
    expect(isPqWrapped(annGrant!.wrappedDek)).toBe(true);
    expect(isPqWrapped(bobGrant!.wrappedDek)).toBe(false);
    expect(isPqWrapped(plan.keyGrants[0]!.wrappedDek)).toBe(true);
    const newDek = await unwrapVaultKey(annGrant!.wrappedDek, ann);
    expect(newDek).not.toBe(oldDek);
    expect(await unwrapVaultKey(bobGrant!.wrappedDek, bob)).toBe(newDek);
    expect(await unwrapVaultKey(plan.keyGrants[0]!.wrappedDek, box)).toBe(newDek);
  });
});


/** An identity as CLI 0.19 (2026-12-04) made it: X25519 plus an X-Wing (ML-KEM-768) key. */
async function xwingIdentity(): Promise<IdentityKeyPair> {
  const require = createRequire(import.meta.url);
  const loaded = require("libsodium-wrappers") as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const na: any = (loaded as any).default ?? loaded;
  await na.ready;
  const base = await generateIdentityKeyPair();
  const xw = na.crypto_kem_xwing_keypair();
  return { publicKey: base.publicKey, secretKey: base.secretKey, pqPublicKey: Buffer.from(xw.publicKey).toString("base64"), pqSecretKey: Buffer.from(xw.privateKey).toString("base64") };
}

describe("legacy X-Wing (ML-KEM-768) grants and the move to ML-KEM-1024", () => {
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/pq1-legacy-grant.json", import.meta.url)), "utf8"));

  it("opens a pq1 grant written by the CLI 0.19.1 code, byte for byte", async () => {
    expect(fixture.pq1Grant.startsWith(PQ_WRAP_PREFIX_LEGACY)).toBe(true);
    expect(pqWrapVersion(fixture.pq1Grant)).toBe(1);
    expect(isPqWrapped(fixture.pq1Grant)).toBe(true);
    expect(isCurrentPqWrap(fixture.pq1Grant)).toBe(false);
    expect(await unwrapVaultKey(fixture.pq1Grant, fixture.identity)).toBe(fixture.dek);
    expect(await unwrapVaultKey(fixture.classicalGrant, fixture.identity)).toBe(fixture.dek);
    expect(await decryptValue(fixture.value, fixture.dek)).toBe(fixture.value.plaintext);
  });

  it("round trip: 768 legacy grant -> upgraded identity -> re-sealed as 1024 -> same vault key and value", async () => {
    const before: IdentityKeyPair = fixture.identity;
    expect(needsPqUpgrade(before)).toBe(true);
    const after = await upgradePqKeys(before);
    expect(after.publicKey).toBe(before.publicKey);
    expect(after.secretKey).toBe(before.secretKey);
    expect(after.legacyPqSecretKey).toBe(before.pqSecretKey);
    expect(Buffer.from(after.pqPublicKey!, "base64")).toHaveLength(1568);
    expect(needsPqUpgrade(after)).toBe(false);
    expect(await upgradePqKeys(after)).toBe(after);

    // The upgraded identity still opens the old grant (it kept the X-Wing seed) ...
    const dek = await unwrapVaultKey(fixture.pq1Grant, after);
    expect(dek).toBe(fixture.dek);
    // ... re-seals it in the ML-KEM-1024 wrap ...
    const resealed = await wrapVaultKey(dek, after);
    expect(isCurrentPqWrap(resealed)).toBe(true);
    expect(await unwrapVaultKey(resealed, after)).toBe(fixture.dek);
    expect(await decryptValue(fixture.value, await unwrapVaultKey(resealed, after))).toBe("legacy-768-secret");
    // ... which the pre-upgrade identity cannot open (it has no ML-KEM-1024 key).
    await expect(unwrapVaultKey(resealed, before)).rejects.toBeInstanceOf(PqKeyMissingError);
    // And without the kept X-Wing seed, the old grant would be stranded: that is why it is kept.
    const { legacyPqSecretKey: _gone, ...forgetful } = after;
    await expect(unwrapVaultKey(fixture.pq1Grant, forgetful)).rejects.toBeInstanceOf(PqKeyMissingError);
  });

  it("still seals pq1 to a teammate whose registered key is X-Wing, and pq2 once they upgrade", async () => {
    const mate = await xwingIdentity();
    const dek = await generateVaultKey();
    const old = await wrapVaultKey(dek, mate);
    expect(pqWrapVersion(old)).toBe(1);
    expect(await unwrapVaultKey(old, mate)).toBe(dek);
    const upgraded = await upgradePqKeys(mate);
    const fresh = await wrapVaultKey(dek, upgraded);
    expect(pqWrapVersion(fresh)).toBe(2);
    expect(await unwrapVaultKey(fresh, upgraded)).toBe(dek);
    expect(await unwrapVaultKey(old, upgraded)).toBe(dek);
  });

  it("an identity with no post-quantum key upgrades straight to ML-KEM-1024 with nothing kept", async () => {
    const plain = classicalOnly(await generateIdentityKeyPair());
    const up = await upgradePqKeys(plain);
    expect(up.legacyPqSecretKey).toBeUndefined();
    expect(Buffer.from(up.pqSecretKey!, "base64")).toHaveLength(64);
  });
});

describe("the browser copy (apps/pwa/public/identity-key.js) is the same scheme", () => {
  const require = createRequire(import.meta.url);
  const loaded = require("libsodium-wrappers") as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const na: any = (loaded as any).default ?? loaded;
  const source = readFileSync(fileURLToPath(new URL("../../../apps/pwa/public/identity-key.js", import.meta.url)), "utf8");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const window: any = {};
  // The page loads /mlkem1024.js (the @noble/post-quantum bundle) before identity-key.js.
  const bundle = readFileSync(fileURLToPath(new URL("../../../apps/pwa/public/mlkem1024.js", import.meta.url)), "utf8");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctx: any = vm.createContext({ window, crypto: globalThis.crypto, Uint8Array, JSON, String, Error });
  vm.runInContext(bundle, ctx);
  window.logicsrcMlKem1024 = ctx.logicsrcMlKem1024;
  vm.runInContext(source, ctx);
  const ID = window.logicsrcIdentity;
  const portable = (id: IdentityKeyPair) => [id.secretKey, id.pqSecretKey, id.pqSecretKey ? id.legacyPqSecretKey : undefined].filter(Boolean).join(".");
  const b64 = (u8: Uint8Array) => Buffer.from(u8).toString("base64");

  it("opens what the CLI wraps, in both formats", async () => {
    await na.ready;
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    const parsed = ID.split(na, ID.parse(portable(id)));
    expect(b64(ID.openGrant(na, await wrapVaultKey(dek, id), parsed))).toBe(dek);
    // A classical grant to the same identity is below its pin now; forget the pin for this format check.
    setPqPinStore(memoryPinStore());
    expect(b64(ID.openGrant(na, await wrapVaultKey(dek, id.publicKey), parsed))).toBe(dek);
  });

  it("the CLI opens what the browser seals, in both formats", async () => {
    await na.ready;
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    const bytes = Buffer.from(dek, "base64");
    const hybrid = ID.seal(na, bytes, id.publicKey, id.pqPublicKey);
    expect(ID.isPq(hybrid)).toBe(true);
    expect(await unwrapVaultKey(hybrid, id)).toBe(dek);
    expect(await unwrapVaultKey(ID.seal(na, bytes, id.publicKey, ""), id)).toBe(dek);
  });

  it("reads identity.json whole, and names the problem when only the older half was pasted", async () => {
    await na.ready;
    const id = await generateIdentityKeyPair();
    const wrapped = await wrapVaultKey(await generateVaultKey(), id);
    expect(ID.parse(JSON.stringify({ apiUrl: "x", keys: id }))).toBe(portable(id));
    const half = ID.split(na, ID.parse(id.secretKey));
    let caught: { code?: string; message?: string } = {};
    try { ID.openGrant(na, wrapped, half); } catch (e) { caught = e as typeof caught; }
    expect(caught.code).toBe("pq_key_missing");
    expect(caught.message).toMatch(/logicsrc teams key/);
  });

  it("an identity made in the browser works in the CLI", async () => {
    await na.ready;
    const fresh = ID.generate(na);
    const [secretKey, pqSecretKey] = fresh.secret.split(".");
    const id: IdentityKeyPair = { publicKey: fresh.publicKey, secretKey, pqPublicKey: fresh.pqPublicKey, pqSecretKey };
    expect(Buffer.from(pqSecretKey!, "base64")).toHaveLength(64);
    expect(await pqPublicKeyForSecret(pqSecretKey!)).toBe(fresh.pqPublicKey);
    const dek = await generateVaultKey();
    expect(await unwrapVaultKey(await wrapVaultKey(dek, id), id)).toBe(dek);
  });

  it("CLI <-> browser: an upgraded identity's three-part key opens pq2 AND pq1 grants in the browser", async () => {
    await na.ready;
    const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/pq1-legacy-grant.json", import.meta.url)), "utf8"));
    const up = await upgradePqKeys(fixture.identity);
    const parts = portable(up).split(".");
    expect(parts).toHaveLength(3);
    const parsed = ID.split(na, ID.parse(portable(up)));
    expect(b64(ID.openGrant(na, fixture.pq1Grant, parsed))).toBe(fixture.dek);
    expect(b64(ID.openGrant(na, await wrapVaultKey(fixture.dek, up), parsed))).toBe(fixture.dek);
    // identity.json pasted whole carries the legacy seed too.
    expect(ID.parse(JSON.stringify({ keys: up }))).toBe(portable(up));
  });

  it("CLI <-> browser: the browser seals pq2 to an ML-KEM-1024 key and pq1 to a legacy X-Wing key, and the CLI opens both", async () => {
    await na.ready;
    const id = await generateIdentityKeyPair();
    const mate = await xwingIdentity();
    const dek = await generateVaultKey();
    const bytes = Buffer.from(dek, "base64");
    const toNew = ID.seal(na, bytes, id.publicKey, id.pqPublicKey);
    const toOld = ID.seal(na, bytes, mate.publicKey, mate.pqPublicKey);
    expect(toNew.startsWith("pq2.")).toBe(true);
    expect(toOld.startsWith("pq1.")).toBe(true);
    expect(await unwrapVaultKey(toNew, id)).toBe(dek);
    expect(await unwrapVaultKey(toOld, mate)).toBe(dek);
    // A key pasted from before the upgrade (X-Wing only) is told what to do on a pq2 grant.
    const oldPaste = ID.split(na, `${mate.secretKey}.${mate.pqSecretKey}`);
    let caught: { code?: string } = {};
    try { ID.openGrant(na, await wrapVaultKey(dek, await upgradePqKeys(mate)), oldPaste); } catch (e) { caught = e as typeof caught; }
    expect(caught.code).toBe("pq_key_missing");
  });
});

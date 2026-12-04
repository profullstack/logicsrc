// The post-quantum vault-key wrap ("pq1").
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
  PqKeyMissingError,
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
import { encryptValue } from "./crypto.js";
import { fingerprintValue } from "./fingerprint.js";

const classicalOnly = (id: IdentityKeyPair): IdentityKeyPair => ({ publicKey: id.publicKey, secretKey: id.secretKey });

describe("post-quantum vault key wrap", () => {
  it("a new identity carries a post-quantum keypair that derives from its own secret", async () => {
    const id = await generateIdentityKeyPair();
    expect(Buffer.from(id.pqPublicKey!, "base64")).toHaveLength(1216);
    expect(Buffer.from(id.pqSecretKey!, "base64")).toHaveLength(32);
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
    // X-Wing ciphertext (1120) + nonce (24) + MAC (16) + sealed box (32 + 48).
    expect(Buffer.from(wrapped.slice(PQ_WRAP_PREFIX.length), "base64")).toHaveLength(1120 + 24 + 16 + 80);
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
    for (const at of [3, 1120 + 2, raw.length - 1]) {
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

describe("the browser copy (apps/pwa/public/identity-key.js) is the same scheme", () => {
  const require = createRequire(import.meta.url);
  const loaded = require("libsodium-wrappers") as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const na: any = (loaded as any).default ?? loaded;
  const source = readFileSync(fileURLToPath(new URL("../../../apps/pwa/public/identity-key.js", import.meta.url)), "utf8");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const window: any = {};
  vm.runInNewContext(source, { window, Uint8Array, JSON, String, Error });
  const ID = window.logicsrcIdentity;
  const portable = (id: IdentityKeyPair) => (id.pqSecretKey ? `${id.secretKey}.${id.pqSecretKey}` : id.secretKey);
  const b64 = (u8: Uint8Array) => Buffer.from(u8).toString("base64");

  it("opens what the CLI wraps, in both formats", async () => {
    await na.ready;
    const id = await generateIdentityKeyPair();
    const dek = await generateVaultKey();
    const parsed = ID.split(na, ID.parse(portable(id)));
    expect(b64(ID.openGrant(na, await wrapVaultKey(dek, id), parsed))).toBe(dek);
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
    expect(await pqPublicKeyForSecret(pqSecretKey)).toBe(fresh.pqPublicKey);
    const dek = await generateVaultKey();
    expect(await unwrapVaultKey(await wrapVaultKey(dek, id), id)).toBe(dek);
  });
});

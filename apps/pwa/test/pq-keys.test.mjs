// Post-quantum identity keys, server side (2026-12).
//
// The server never uses these keys; it only stores and publishes them. What it
// must get right is who may attach one, and never leaving teammates sealing to
// a key whose secret is gone:
//   - a machine key ADDING one keeps its grants (they still open);
//   - a machine key CHANGING one drops them (they no longer could);
//   - a client from before post-quantum keys still works unchanged.
process.env.DATABASE_URL = process.env.PWA_TEST_DATABASE_URL || ":memory:";

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import sodium from "libsodium-wrappers";

const here = dirname(fileURLToPath(import.meta.url));
const { db, run, get, isPostgres } = await import("../src/db.mjs");
const { credshareRouter } = await import("../src/routes/credshare.mjs");
const { apiKeysRouter } = await import("../src/routes/apikeys.mjs");
const { createApiKey } = await import("../src/lib/apikey.mjs");

await sodium.ready;
const b64 = (u8) => sodium.to_base64(u8, sodium.base64_variants.ORIGINAL);
const x25519 = () => b64(sodium.crypto_box_keypair().publicKey);
const xwing = () => b64(sodium.crypto_kem_xwing_keypair().publicKey);
const { ml_kem1024 } = await import("@noble/post-quantum/ml-kem.js");
const mlkem1024 = () => b64(ml_kem1024.keygen().publicKey);

for (const file of ["001_auth.sql", "002_credshare.sql", "005_machine_keys.sql", "007_hardening.sql", "016_pq_identity_keys.sql"]) {
  if (isPostgres && file === "001_auth.sql") { await db.execute("DROP SCHEMA public CASCADE"); await db.execute("CREATE SCHEMA public"); }
  const sql = readFileSync(join(here, "..", "src", isPostgres ? "migrations-pg" : "migrations", file), "utf8");
  for (const statement of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await db.execute(statement);
}

const now = Date.now();
await run(`INSERT INTO users (id, email, created_at) VALUES (?,?,?)`, ["u_ann", "ann@example.com", now]);
await run(`INSERT INTO users (id, email, created_at) VALUES (?,?,?)`, ["u_new", "new@example.com", now]);
const annKey = x25519();
await run(`INSERT INTO credshare_keys (user_id, public_key, updated_at) VALUES (?,?,?)`, ["u_ann", annKey, now]);
await run(`INSERT INTO credshare_teams (id, slug, name, created_by, created_at) VALUES (?,?,?,?,?)`, ["t_acme", "acme", "acme", "u_ann", now]);
await run(`INSERT INTO credshare_members (id, team_id, user_id, email, role, status, created_at) VALUES (?,?,?,?,?,?,?)`, ["m_ann", "t_acme", "u_ann", "ann@example.com", "owner", "active", now]);
await run(`INSERT INTO credshare_members (id, team_id, user_id, email, role, status, created_at) VALUES (?,?,?,?,?,?,?)`, ["m_new", "t_acme", "u_new", "new@example.com", "member", "active", now]);
await run(`INSERT INTO credshare_vaults (id, team_id, name, created_by, created_at) VALUES (?,?,?,?,?)`, ["v_web", "t_acme", "web--prod", "u_ann", now]);
await run(`INSERT INTO credshare_vault_grants (vault_id, user_id, wrapped_dek, granted_by, created_at) VALUES (?,?,?,?,?)`, ["v_web", "u_ann", "c2VhbGVk", "u_ann", now]);

const app = express();
app.use(express.json());
app.use(credshareRouter);
app.use(apiKeysRouter);
const server = app.listen(0);
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, path, token, body) => {
  const h = { accept: "application/json", authorization: `Bearer ${token}` };
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
test.after(() => new Promise((r) => server.close(r)));

const { plaintext: annToken } = await createApiKey("u_ann", "cli");
const { plaintext: newToken } = await createApiKey("u_new", "cli");
const { plaintext: boxToken, row: box } = await createApiKey("u_ann", "deploy", { kind: "machine", teamId: "t_acme", readOnly: true });
const boxGrants = async () => Number((await get(`SELECT COUNT(*) AS n FROM credshare_key_grants WHERE api_key_id = ?`, [box.id])).n);

test("a first registration stores both halves, and every lookup publishes them", async () => {
  const publicKey = x25519(), pqPublicKey = xwing();
  const r = await call("POST", "/api/credshare/keys", newToken, { publicKey, pqPublicKey });
  assert.equal(r.status, 200);
  assert.equal(r.body.pqPublicKey, pqPublicKey);
  assert.equal((await call("GET", "/api/credshare/me", newToken)).body.user.pqPublicKey, pqPublicKey);
  assert.equal((await call("GET", "/api/credshare/users?email=new@example.com", annToken)).body.pqPublicKey, pqPublicKey);
  const members = (await call("GET", "/api/credshare/teams/acme/members", annToken)).body.members;
  assert.equal(members.find((m) => m.email === "new@example.com").pqPublicKey, pqPublicKey);
  assert.equal(members.find((m) => m.email === "ann@example.com").pqPublicKey, null);
  const grants = (await call("GET", "/api/credshare/vaults/v_web/grants", annToken)).body.grants;
  assert.equal(grants.find((g) => g.email === "new@example.com").pqPublicKey, pqPublicKey);
  assert.equal(grants.find((g) => g.email === "ann@example.com").pqWrapped, false);
});

test("a client from before post-quantum keys registers and reads exactly as it did", async () => {
  const r = await call("POST", "/api/credshare/keys", annToken, { publicKey: annKey });
  assert.equal(r.status, 200);
  assert.equal(r.body.publicKey, annKey);
  assert.equal((await call("GET", "/api/credshare/me", annToken)).body.user.pqPublicKey, null);
});

test("a malformed post-quantum key is refused, not stored", async () => {
  for (const bad of ["nope", annKey, 42]) {
    const r = await call("POST", "/api/credshare/keys", boxToken, { publicKey: x25519(), pqPublicKey: bad });
    assert.equal(r.status, 422);
  }
  const r = await call("POST", "/api/credshare/keys/pq", annToken, { pqPublicKey: annKey, challengeId: "x", answer: "y" });
  assert.equal(r.status, 422);
});

test("the grants in a post-quantum registration must be in the post-quantum wrap", async () => {
  // Proof aside, a plain sealed box here would be a downgrade written under a flattering label.
  const ch = await call("POST", "/api/credshare/keys/challenge", annToken, {});
  assert.equal(ch.status, 200);
  const r = await call("POST", "/api/credshare/keys/pq", annToken, { pqPublicKey: xwing(), challengeId: ch.body.challengeId, answer: "wrong", grants: [{ vaultId: "v_web", wrappedDek: "c2VhbGVk" }] });
  assert.equal(r.status, 403);
  assert.equal((await get(`SELECT wrapped_dek FROM credshare_vault_grants WHERE vault_id = ? AND user_id = ?`, ["v_web", "u_ann"])).wrapped_dek, "c2VhbGVk");
});

test("a machine key from before: adding a post-quantum key keeps its grants", async () => {
  const publicKey = x25519();
  assert.equal((await call("POST", "/api/credshare/keys", boxToken, { publicKey })).status, 200);
  await run(`INSERT INTO credshare_key_grants (vault_id, api_key_id, wrapped_dek, granted_by, created_at) VALUES (?,?,?,?,?)`, ["v_web", box.id, "c2VhbGVk", "u_ann", now]);
  const pqPublicKey = xwing();
  const r = await call("POST", "/api/credshare/keys", boxToken, { publicKey, pqPublicKey });
  assert.equal(r.status, 200);
  assert.equal(r.body.pqPublicKey, pqPublicKey);
  assert.equal(r.body.droppedGrants, 0);
  assert.equal(await boxGrants(), 1);
  assert.equal((await call("GET", "/api/credshare/me", boxToken)).body.user.pqPublicKey, pqPublicKey);
  const kg = (await call("GET", "/api/credshare/vaults/v_web/key-grants", annToken)).body.keyGrants[0];
  assert.equal(kg.pqPublicKey, pqPublicKey);
  assert.equal(kg.pqWrapped, false);
  const listed = (await call("GET", "/api/keys", annToken)).body.keys.find((k) => k.id === box.id);
  assert.equal(listed.pqPublicKey, pqPublicKey);
  // The same pair again changes nothing.
  assert.equal((await call("POST", "/api/credshare/keys", boxToken, { publicKey, pqPublicKey })).body.droppedGrants, 0);
  assert.equal(await boxGrants(), 1);
});

test("a machine key CHANGING its post-quantum key drops the grants that key could open", async () => {
  const current = (await get(`SELECT public_key FROM api_keys WHERE id = ?`, [box.id])).public_key;
  const r = await call("POST", "/api/credshare/keys", boxToken, { publicKey: current, pqPublicKey: xwing() });
  assert.equal(r.status, 200);
  assert.equal(r.body.droppedGrants, 1);
  assert.equal(await boxGrants(), 0);
});

test("an old client re-registering a machine key clears the stale post-quantum key", async () => {
  const next = x25519();
  const r = await call("POST", "/api/credshare/keys", boxToken, { publicKey: next });
  assert.equal(r.status, 200);
  const row = await get(`SELECT public_key, pq_public_key FROM api_keys WHERE id = ?`, [box.id]);
  assert.equal(row.public_key, next);
  assert.equal(row.pq_public_key, null);
});

test("ML-KEM-1024 public keys (1568 bytes) are accepted; other lengths are not", async () => {
  await run(`INSERT INTO users (id, email, created_at) VALUES (?,?,?)`, ["u_k1024", "k1024@example.com", Date.now()]);
  const { plaintext } = await createApiKey("u_k1024", "cli");
  const bad = await call("POST", "/api/credshare/keys", plaintext, { publicKey: x25519(), pqPublicKey: b64(new Uint8Array(1500)) });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /ML-KEM-1024/);
  const pqPublicKey = mlkem1024();
  const r = await call("POST", "/api/credshare/keys", plaintext, { publicKey: x25519(), pqPublicKey });
  assert.equal(r.status, 200);
  assert.equal(r.body.pqPublicKey, pqPublicKey);
});

test("pages that open grants load the ML-KEM-1024 bundle before identity-key.js", async () => {
  for (const file of ["src/routes/pages.mjs", "src/routes/app-grants.mjs", "src/lib/vault-page.mjs"]) {
    const src = readFileSync(join(here, "..", file), "utf8");
    const a = src.indexOf("/mlkem1024.js"), b = src.indexOf("/identity-key.js");
    assert.ok(a > 0 && a < b, `${file} loads /mlkem1024.js before /identity-key.js`);
  }
});

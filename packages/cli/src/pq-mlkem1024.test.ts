import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Server } from "node:http";

/**
 * Moving a team from the 2026-12-04 X-Wing (X25519 + ML-KEM-768) grants to
 * ML-KEM-1024, end to end against the real credentials-app routes on an
 * in-memory database.
 *
 * carol and dave start as CLI 0.19 left them: an X-Wing key registered, every
 * grant in the pq1 wrap. Nothing may stop opening at any step, the upgrade
 * must need no password and no action from anyone, and a copy of carol's old
 * identity (a second machine, a backup) must be told exactly what to do.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pwa = (rel: string) => pathToFileURL(join(here, "..", "..", "..", "apps", "pwa", "src", rel)).href;

type Db = { execute(stmt: string | { sql: string; args: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }> };
let db: Db;
let server: Server;
let base = "";
let carolToken = "";
let daveToken = "";
let erinToken = "";
let createApiKey: (userId: string, name: string, opts?: Record<string, unknown>) => Promise<{ plaintext: string; row: { id: string } }>;
const scratch = mkdtempSync(join(process.env.LOGICSRC_TEST_TMP || tmpdir(), "logicsrc-pq1024-"));
const carolHome = join(scratch, "carol");
const carolCopyHome = join(scratch, "carol-copy");
const daveHome = join(scratch, "dave");
const erinHome = join(scratch, "erin");
const saved = { ...process.env };

const as = (home: string) => {
  process.env.LOGICSRC_HOME = home;
  delete process.env.LOGICSRC_API_KEY;
};
const identityOf = (home: string) => JSON.parse(readFileSync(join(home, "identity.json"), "utf8"));
const writeIdentity = (home: string, body: unknown) => writeFileSync(join(home, "identity.json"), JSON.stringify(body), { mode: 0o600 });
const envFile = (name: string, body: string) => {
  const p = join(scratch, name);
  writeFileSync(p, body);
  return p;
};
const grants = async () =>
  (await db.execute({ sql: "SELECT g.user_id, v.name, g.wrapped_dek FROM credshare_vault_grants g JOIN credshare_vaults v ON v.id = g.vault_id ORDER BY v.name, g.user_id", args: [] })).rows as Array<{ user_id: string; name: string; wrapped_dek: string }>;
const pqKeyOf = async (userId: string) =>
  ((await db.execute({ sql: "SELECT pq_public_key FROM credshare_keys WHERE user_id = ?", args: [userId] })).rows[0]?.pq_public_key ?? null) as string | null;
const bytes = (b64: string | null) => (b64 ? Buffer.from(b64, "base64").length : 0);

/** An X-Wing keypair, as libsodium (and so CLI 0.19) makes it. */
async function xwingKeyPair() {
  const require = createRequire(import.meta.url);
  const loaded = require("libsodium-wrappers") as { default?: unknown };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const na: any = (loaded as any).default ?? loaded;
  await na.ready;
  const kp = na.crypto_kem_xwing_keypair();
  return { pqPublicKey: Buffer.from(kp.publicKey).toString("base64"), pqSecretKey: Buffer.from(kp.privateKey).toString("base64") };
}

/** An identity as CLI 0.19 left it on disk: X25519 plus an X-Wing key. */
async function xwingIdentity(home: string) {
  const { generateIdentityKeyPair } = await import("@logicsrc/plugin-credential-sharing");
  const full = await generateIdentityKeyPair();
  mkdirSync(home, { recursive: true });
  const now = new Date().toISOString();
  writeIdentity(home, { apiUrl: base, keys: { publicKey: full.publicKey, secretKey: full.secretKey, ...(await xwingKeyPair()) }, createdAt: now, updatedAt: now });
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  process.env.LOGICSRC_PQ_AUTO_UPGRADE = "on";
  delete process.env.LOGICSRC_IDENTITY_FILE;
  ({ db } = (await import(pwa("db.mjs"))) as { db: Db });
  for (const file of ["001_auth.sql", "002_credshare.sql", "005_machine_keys.sql", "007_hardening.sql", "016_pq_identity_keys.sql"]) {
    const sql = readFileSync(fileURLToPath(pwa(join("migrations", file))), "utf8");
    for (const statement of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await db.execute(statement);
  }
  for (const [id, email] of [["u_carol", "carol@example.com"], ["u_dave", "dave@example.com"], ["u_erin", "erin@example.com"]]) {
    await db.execute({ sql: "INSERT INTO users (id, email, created_at) VALUES (?,?,?)", args: [id, email, Date.now()] });
  }
  const expressModule = "express";
  const { default: express } = (await import(expressModule)) as { default: any };
  const { credshareRouter } = await import(pwa("routes/credshare.mjs"));
  const { apiKeysRouter } = await import(pwa("routes/apikeys.mjs"));
  ({ createApiKey } = await import(pwa("lib/apikey.mjs")));
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.use(credshareRouter);
  app.use(apiKeysRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LOGICSRC_API = base;
  carolToken = (await createApiKey("u_carol", "carol-laptop")).plaintext;
  daveToken = (await createApiKey("u_dave", "dave-laptop")).plaintext;
  erinToken = (await createApiKey("u_erin", "erin-laptop")).plaintext;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
});

describe("X-Wing (ML-KEM-768) team -> ML-KEM-1024", () => {
  it("sets up a team as CLI 0.19 left it: X-Wing keys registered, every grant pq1", async () => {
    const { loginAction, teamsPushAction, teamsGrantAction } = await import("./teams.js");
    const { TeamClient, pqWrapVersion } = await import("@logicsrc/plugin-credential-sharing");
    await xwingIdentity(carolHome);
    await xwingIdentity(daveHome);
    as(daveHome);
    await loginAction({ token: daveToken });
    as(carolHome);
    await loginAction({ token: carolToken });
    expect(bytes(await pqKeyOf("u_carol"))).toBe(1216);
    expect(bytes(await pqKeyOf("u_dave"))).toBe(1216);
    const carol = new TeamClient({ apiUrl: base, token: carolToken });
    await carol.createTeam("acme");
    const invite = await carol.invite("acme", "dave@example.com");
    await new TeamClient({ apiUrl: base, token: daveToken }).acceptInvite(invite.token!);
    // Pushed and granted with the auto-upgrade off: this is the state on 2026-12-05.
    process.env.LOGICSRC_PQ_AUTO_UPGRADE = "off";
    await teamsPushAction("acme", "web", "prod", { env: envFile("web.env", "A=1\nB=two\n"), format: "json" });
    await teamsPushAction("acme", "api", "prod", { env: envFile("api.env", "C=3\n"), format: "json" });
    await teamsGrantAction("acme", "web", "prod", "dave@example.com", "json");
    process.env.LOGICSRC_PQ_AUTO_UPGRADE = "on";
    const rows = await grants();
    expect(rows).toHaveLength(3);
    expect(rows.every((g) => pqWrapVersion(g.wrapped_dek) === 1)).toBe(true);
    // A copy of carol's identity as it is now (a second machine, a backup).
    mkdirSync(carolCopyHome, { recursive: true });
    copyFileSync(join(carolHome, "identity.json"), join(carolCopyHome, "identity.json"));
  });

  it("the next teams command moves carol to ML-KEM-1024 on its own, with copies kept, and every value still opens", async () => {
    const { autoPqUpgrade } = await import("./hardening.js");
    const { teamsPullAction } = await import("./teams.js");
    const { pqPublicKeyForSecret, pqWrapVersion } = await import("@logicsrc/plugin-credential-sharing");
    as(carolHome);
    const before = identityOf(carolHome);
    await autoPqUpgrade();
    const after = identityOf(carolHome);
    // Same X25519 identity (teammates' pins hold), a new ML-KEM-1024 key, the X-Wing seed kept.
    expect(after.keys.publicKey).toBe(before.keys.publicKey);
    expect(after.keys.secretKey).toBe(before.keys.secretKey);
    expect(bytes(after.keys.pqSecretKey)).toBe(64);
    expect(bytes(after.keys.pqPublicKey)).toBe(1568);
    expect(await pqPublicKeyForSecret(after.keys.pqSecretKey)).toBe(after.keys.pqPublicKey);
    expect(after.keys.legacyPqSecretKey).toBe(before.keys.pqSecretKey);
    expect(after.pqResealPending).toBeUndefined();
    expect(statSync(join(carolHome, "identity.json")).mode & 0o777).toBe(0o600);
    // Copies of what was replaced: the identity file and the old grants (ciphertext), both 0600.
    expect(JSON.parse(readFileSync(join(carolHome, "identity.bak-001.json"), "utf8")).keys).toEqual(before.keys);
    const grantsBackup = JSON.parse(readFileSync(join(carolHome, "pq-grants.bak-001.json"), "utf8"));
    expect(grantsBackup.grants).toHaveLength(2);
    expect(statSync(join(carolHome, "pq-grants.bak-001.json")).mode & 0o777).toBe(0o600);
    // Server: the new key, carol's grants all pq2; dave's untouched (still pq1, still his).
    expect(await pqKeyOf("u_carol")).toBe(after.keys.pqPublicKey);
    const rows = await grants();
    expect(rows.filter((g) => g.user_id === "u_carol").every((g) => pqWrapVersion(g.wrapped_dek) === 2)).toBe(true);
    expect(rows.filter((g) => g.user_id === "u_dave").every((g) => pqWrapVersion(g.wrapped_dek) === 1)).toBe(true);
    const out = join(scratch, "carol-web.env");
    await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/B=two/);
    // Once done, it does nothing (no second backup).
    await autoPqUpgrade();
    expect(readdirSync(carolHome).filter((f) => f.startsWith("identity.bak-"))).toHaveLength(1);
  });

  it("dave, not yet upgraded, still opens his pq1 grant; a new grant to him is pq1 until he upgrades", async () => {
    const { teamsPullAction, teamsGrantAction } = await import("./teams.js");
    const { pqWrapVersion } = await import("@logicsrc/plugin-credential-sharing");
    process.env.LOGICSRC_PQ_AUTO_UPGRADE = "off";
    as(daveHome);
    const out = join(scratch, "dave-web.env");
    await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/A=1/);
    as(carolHome);
    await teamsGrantAction("acme", "api", "prod", "dave@example.com", "json");
    const row = (await grants()).find((g) => g.user_id === "u_dave" && g.name === "api--prod");
    expect(pqWrapVersion(row!.wrapped_dek)).toBe(1);
    process.env.LOGICSRC_PQ_AUTO_UPGRADE = "on";
  });

  it("dave's explicit pq-upgrade (batched) moves him; a re-key then gives everyone pq2", async () => {
    const { teamsPqUpgradeAction, teamsRekeyAction } = await import("./hardening.js");
    const { teamsPullAction } = await import("./teams.js");
    const { pqWrapVersion } = await import("@logicsrc/plugin-credential-sharing");
    as(daveHome);
    await teamsPqUpgradeAction({ format: "json", batchSize: 1 });
    expect(bytes(await pqKeyOf("u_dave"))).toBe(1568);
    expect((await grants()).filter((g) => g.user_id === "u_dave").every((g) => pqWrapVersion(g.wrapped_dek) === 2)).toBe(true);
    as(carolHome);
    await teamsRekeyAction("acme", undefined, undefined, { all: true, format: "json" });
    expect((await grants()).every((g) => pqWrapVersion(g.wrapped_dek) === 2)).toBe(true);
    as(daveHome);
    const out = join(scratch, "dave-api.env");
    await teamsPullAction("acme", "api", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/C=3/);
  });

  it("the old copy of carol's identity is told to import the full key, and opens everything once it does", async () => {
    const { teamsPullAction, exportIdentitySecret } = await import("./teams.js");
    const { autoPqUpgrade } = await import("./hardening.js");
    as(carolCopyHome);
    // The copy must not mint a second ML-KEM-1024 key for the account.
    await autoPqUpgrade();
    expect(await pqKeyOf("u_carol")).toBe(identityOf(carolHome).keys.pqPublicKey);
    const out = join(scratch, "carol-copy-web.env");
    await expect(teamsPullAction("acme", "web", "prod", { env: out, format: "json" })).rejects.toThrow(/logicsrc teams key --import/);
    // The three-part export (X25519, ML-KEM-1024, X-Wing) imports there.
    const exported = exportIdentitySecret(identityOf(carolHome).keys);
    expect(exported.split(".")).toHaveLength(3);
    // What `teams key --import` reads from it (fd 0 is not available under vitest).
    const { parseIdentitySecret } = await import("./teams.js");
    const parsed = parseIdentitySecret(exported);
    expect(parsed.legacyPqSecretKey).toBe(identityOf(carolHome).keys.legacyPqSecretKey);
    writeIdentity(carolCopyHome, { ...identityOf(carolCopyHome), keys: identityOf(carolHome).keys });
    await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/B=two/);
  });

  it("an upgrade that stopped after the local write (server still on X-Wing) finishes on the next command", async () => {
    const { loginAction, teamsPushAction } = await import("./teams.js");
    const { autoPqUpgrade } = await import("./hardening.js");
    const { upgradePqKeys, pqWrapVersion, TeamClient } = await import("@logicsrc/plugin-credential-sharing");
    await xwingIdentity(erinHome);
    as(erinHome);
    process.env.LOGICSRC_PQ_AUTO_UPGRADE = "off";
    await loginAction({ token: erinToken });
    await new TeamClient({ apiUrl: base, token: erinToken }).createTeam("erinco");
    await teamsPushAction("erinco", "app", "prod", { env: envFile("erin.env", "E=5\n"), format: "json" });
    process.env.LOGICSRC_PQ_AUTO_UPGRADE = "on";
    const xwingPub = await pqKeyOf("u_erin");
    expect(bytes(xwingPub)).toBe(1216);
    // The crash: identity.json already holds the new key, the server never heard of it.
    const id = identityOf(erinHome);
    writeIdentity(erinHome, { ...id, keys: await upgradePqKeys(id.keys), pqResealPending: true });
    await autoPqUpgrade();
    const done = identityOf(erinHome);
    expect(done.pqResealPending).toBeUndefined();
    expect(await pqKeyOf("u_erin")).toBe(done.keys.pqPublicKey);
    expect((await grants()).filter((g) => g.user_id === "u_erin").every((g) => pqWrapVersion(g.wrapped_dek) === 2)).toBe(true);
  });

  it("the server refuses a step back to X-Wing, and pq1 grants offered with an ML-KEM-1024 key", async () => {
    const { TeamClient, unwrapVaultKey, generatePqKeyPair, wrapVaultKey, PqDowngradeError, setPqPinStore, memoryPinStore } = await import("@logicsrc/plugin-credential-sharing");
    const carol = new TeamClient({ apiUrl: base, token: carolToken });
    const keys = identityOf(carolHome).keys;
    const prove = async () => {
      const challenge = await carol.identityChallenge();
      return { challengeId: challenge.challengeId, answer: Buffer.from(await unwrapVaultKey(challenge.sealed, keys, { enforcePqFloor: false }), "base64").toString("utf8") };
    };
    const { pqPublicKey: xwingPub } = await xwingKeyPair();
    await expect(carol.registerPqKey({ pqPublicKey: xwingPub, ...(await prove()), grants: [] })).rejects.toThrow(/already has a different post-quantum key/);
    const { pqPublicKey: other1024 } = await generatePqKeyPair();
    await expect(carol.registerPqKey({ pqPublicKey: other1024, ...(await prove()), grants: [] })).rejects.toThrow(/already has a different post-quantum key/);
    const { grants: mine } = await carol.myGrants();
    const dek = await unwrapVaultKey(mine[0]!.wrappedDek, keys);
    // The client's own pin already refuses this downgrade; forget it to show the server refuses it too.
    await expect(wrapVaultKey(dek, { publicKey: keys.publicKey, pqPublicKey: xwingPub })).rejects.toBeInstanceOf(PqDowngradeError);
    setPqPinStore(memoryPinStore());
    const asPq1 = await wrapVaultKey(dek, { publicKey: keys.publicKey, pqPublicKey: xwingPub });
    await expect(carol.registerPqKey({ pqPublicKey: keys.pqPublicKey, ...(await prove()), grants: [{ vaultId: mine[0]!.vaultId, wrappedDek: asPq1 }] })).rejects.toThrow(/pq2\./);
    expect(await pqKeyOf("u_carol")).toBe(keys.pqPublicKey);
  });

  it("a machine key moving its X-Wing key to ML-KEM-1024 keeps its grants", async () => {
    const { TeamClient, generateIdentityKeyPair, generatePqKeyPair } = await import("@logicsrc/plugin-credential-sharing");
    const vault = (await db.execute({ sql: "SELECT id, team_id FROM credshare_vaults WHERE name = 'web--prod'", args: [] })).rows[0] as { id: string; team_id: string };
    const { plaintext, row } = await createApiKey("u_carol", "deploy-box", { kind: "machine", teamId: vault.team_id });
    const box = new TeamClient({ apiUrl: base, token: plaintext });
    const id = await generateIdentityKeyPair();
    const { pqPublicKey: xwingPub } = await xwingKeyPair();
    await box.uploadPublicKey(id.publicKey, xwingPub);
    await db.execute({ sql: "INSERT INTO credshare_key_grants (vault_id, api_key_id, wrapped_dek, granted_by, created_at) VALUES (?,?,?,?,?)", args: [vault.id, row.id, "pq1.placeholder", "u_carol", Date.now()] });
    const { pqPublicKey: mlkemPub } = await generatePqKeyPair();
    const reply = (await box.uploadPublicKey(id.publicKey, mlkemPub)) as { pqPublicKey?: string; droppedGrants?: number };
    expect(reply.pqPublicKey).toBe(mlkemPub);
    expect(reply.droppedGrants).toBe(0);
    const left = await db.execute({ sql: "SELECT COUNT(*) AS n FROM credshare_key_grants WHERE api_key_id = ?", args: [row.id] });
    expect(Number(left.rows[0]!.n)).toBe(1);
  });

  it("a machine key already registered with an X-Wing key moves to ML-KEM-1024 on its next command, keeping its grants", async () => {
    const { ensureApiKeyIdentity, keyIdentityPath, generateIdentityKeyPair, TeamClient } = await import("@logicsrc/plugin-credential-sharing");
    const vault = (await db.execute({ sql: "SELECT id, team_id FROM credshare_vaults WHERE name = 'api--prod'", args: [] })).rows[0] as { id: string; team_id: string };
    const { plaintext, row } = await createApiKey("u_carol", "ci-box", { kind: "machine", teamId: vault.team_id });
    as(join(scratch, "ci-box"));
    mkdirSync(join(scratch, "ci-box"), { recursive: true });
    // As CLI 0.19 left it: X-Wing key, registered, pqRegistered.
    const base0 = await generateIdentityKeyPair();
    const xw = await xwingKeyPair();
    await new TeamClient({ apiUrl: base, token: plaintext }).uploadPublicKey(base0.publicKey, xw.pqPublicKey);
    await db.execute({ sql: "INSERT INTO credshare_key_grants (vault_id, api_key_id, wrapped_dek, granted_by, created_at) VALUES (?,?,?,?,?)", args: [vault.id, row.id, "pq1.placeholder", "u_carol", Date.now()] });
    const file = keyIdentityPath(plaintext);
    mkdirSync(dirname(file), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(file, JSON.stringify({ apiUrl: base, keyKind: "machine", keyId: row.id, keys: { publicKey: base0.publicKey, secretKey: base0.secretKey, ...xw }, registered: true, pqRegistered: true, createdAt: now, updatedAt: now }), { mode: 0o600 });
    const { identity } = await ensureApiKeyIdentity(plaintext, { apiUrl: base });
    expect(bytes(identity.keys.pqSecretKey!)).toBe(64);
    expect(identity.keys.legacyPqSecretKey).toBe(xw.pqSecretKey);
    const stored = (await db.execute({ sql: "SELECT pq_public_key FROM api_keys WHERE id = ?", args: [row.id] })).rows[0]!.pq_public_key as string;
    expect(stored).toBe(identity.keys.pqPublicKey);
    const left = await db.execute({ sql: "SELECT COUNT(*) AS n FROM credshare_key_grants WHERE api_key_id = ?", args: [row.id] });
    expect(Number(left.rows[0]!.n)).toBe(1);
  });
});

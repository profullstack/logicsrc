import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Server } from "node:http";

/**
 * Moving an EXISTING team to post-quantum grants, end to end against the real
 * credentials-app routes on an in-memory database.
 *
 * ann and bob start as identities from before 2026-12: X25519 only, every
 * grant a plain sealed box. The upgrade has to keep every value readable at
 * every step, never strand a machine silently, and never be something a stolen
 * API token can do to someone.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pwa = (rel: string) => pathToFileURL(join(here, "..", "..", "..", "apps", "pwa", "src", rel)).href;

type Db = { execute(stmt: string | { sql: string; args: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }> };
let db: Db;
let server: Server;
let base = "";
let annToken = "";
let bobToken = "";
const scratch = mkdtempSync(join(process.env.LOGICSRC_TEST_TMP || tmpdir(), "logicsrc-pq-"));
const annHome = join(scratch, "ann");
const annOtherHome = join(scratch, "ann-second-laptop");
const bobHome = join(scratch, "bob");
const saved = { ...process.env };

const as = (home: string) => {
  process.env.LOGICSRC_HOME = home;
  delete process.env.LOGICSRC_API_KEY;
};
const identityOf = (home: string) => JSON.parse(readFileSync(join(home, "identity.json"), "utf8"));
const envFile = (name: string, body: string) => {
  const p = join(scratch, name);
  writeFileSync(p, body);
  return p;
};
const grants = async () =>
  (await db.execute({ sql: "SELECT g.user_id, v.name, g.wrapped_dek FROM credshare_vault_grants g JOIN credshare_vaults v ON v.id = g.vault_id ORDER BY v.name, g.user_id", args: [] })).rows as Array<{ user_id: string; name: string; wrapped_dek: string }>;
const pqKeyOf = async (userId: string) =>
  (await db.execute({ sql: "SELECT pq_public_key FROM credshare_keys WHERE user_id = ?", args: [userId] })).rows[0]?.pq_public_key ?? null;

/** An identity as a CLI from before post-quantum keys left it on disk. */
async function legacyIdentity(home: string) {
  const { generateIdentityKeyPair } = await import("@logicsrc/plugin-credential-sharing");
  const full = await generateIdentityKeyPair();
  mkdirSync(home, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(home, "identity.json"), JSON.stringify({ apiUrl: base, keys: { publicKey: full.publicKey, secretKey: full.secretKey }, createdAt: now, updatedAt: now }), { mode: 0o600 });
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  delete process.env.LOGICSRC_IDENTITY_FILE;
  ({ db } = (await import(pwa("db.mjs"))) as { db: Db });
  for (const file of ["001_auth.sql", "002_credshare.sql", "005_machine_keys.sql", "007_hardening.sql", "016_pq_identity_keys.sql"]) {
    const sql = readFileSync(fileURLToPath(pwa(join("migrations", file))), "utf8");
    for (const statement of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await db.execute(statement);
  }
  for (const [id, email] of [["u_ann", "ann@example.com"], ["u_bob", "bob@example.com"]]) {
    await db.execute({ sql: "INSERT INTO users (id, email, created_at) VALUES (?,?,?)", args: [id, email, Date.now()] });
  }
  const expressModule = "express";
  const { default: express } = (await import(expressModule)) as { default: any };
  const { credshareRouter } = await import(pwa("routes/credshare.mjs"));
  const { apiKeysRouter } = await import(pwa("routes/apikeys.mjs"));
  const { createApiKey } = await import(pwa("lib/apikey.mjs"));
  const app = express();
  app.use(express.json());
  app.use(credshareRouter);
  app.use(apiKeysRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LOGICSRC_API = base;
  annToken = (await createApiKey("u_ann", "ann-laptop")).plaintext;
  bobToken = (await createApiKey("u_bob", "bob-laptop")).plaintext;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
});

describe("upgrading an existing team to post-quantum grants", () => {
  it("sets up a team as it was before: X25519 identities, plain sealed grants", async () => {
    const { loginAction, teamsPushAction, teamsGrantAction } = await import("./teams.js");
    const { TeamClient, isPqWrapped } = await import("@logicsrc/plugin-credential-sharing");
    await legacyIdentity(annHome);
    await legacyIdentity(bobHome);
    as(bobHome);
    await loginAction({ token: bobToken });
    as(annHome);
    await loginAction({ token: annToken });
    const ann = new TeamClient({ apiUrl: base, token: annToken });
    await ann.createTeam("acme");
    const invite = await ann.invite("acme", "bob@example.com");
    await new TeamClient({ apiUrl: base, token: bobToken }).acceptInvite(invite.token!);
    await teamsPushAction("acme", "web", "prod", { env: envFile("web.env", "A=1\nB=two\n"), format: "json" });
    await teamsPushAction("acme", "api", "prod", { env: envFile("api.env", "C=3\n"), format: "json" });
    await teamsGrantAction("acme", "web", "prod", "bob@example.com", "json");
    const rows = await grants();
    expect(rows).toHaveLength(3);
    expect(rows.some((g) => isPqWrapped(g.wrapped_dek))).toBe(false);
    expect(await pqKeyOf("u_ann")).toBeNull();
    // ann's second laptop holds a copy of the same (old) identity.
    mkdirSync(annOtherHome, { recursive: true });
    copyFileSync(join(annHome, "identity.json"), join(annOtherHome, "identity.json"));
  });

  it("a login does not attach a post-quantum key to an identity that already exists", async () => {
    const { TeamClient, generatePqKeyPair } = await import("@logicsrc/plugin-credential-sharing");
    const ann = new TeamClient({ apiUrl: base, token: annToken });
    const { pqPublicKey } = await generatePqKeyPair();
    await ann.uploadPublicKey(identityOf(annHome).keys.publicKey, pqPublicKey);
    expect(await pqKeyOf("u_ann")).toBeNull();
  });

  it("a stolen token cannot attach one either: it takes proof of the identity key", async () => {
    const { TeamClient, generatePqKeyPair } = await import("@logicsrc/plugin-credential-sharing");
    const thief = new TeamClient({ apiUrl: base, token: annToken });
    const { pqPublicKey } = await generatePqKeyPair();
    const challenge = await thief.identityChallenge();
    await expect(thief.registerPqKey({ pqPublicKey, challengeId: challenge.challengeId, answer: "guess", grants: [] })).rejects.toThrow(/Proof of the current identity key failed/);
    // One guess per challenge: the right answer no longer works on it either.
    expect(await pqKeyOf("u_ann")).toBeNull();
  });

  it("pq-upgrade adds the key, keeps a copy of the old file, and re-seals every grant ann holds", async () => {
    const { teamsPqUpgradeAction } = await import("./hardening.js");
    const { teamsPullAction } = await import("./teams.js");
    const { isPqWrapped, pqPublicKeyForSecret } = await import("@logicsrc/plugin-credential-sharing");
    as(annHome);
    const before = identityOf(annHome);
    // One grant per request: ann holds two, so this is the batched path a
    // person with hundreds of grants takes (they do not fit one request body).
    await teamsPqUpgradeAction({ format: "json", batchSize: 1 });
    const after = identityOf(annHome);
    // Same X25519 identity (so teammates' pins still hold), plus the new half.
    expect(after.keys.publicKey).toBe(before.keys.publicKey);
    expect(after.keys.secretKey).toBe(before.keys.secretKey);
    expect(await pqPublicKeyForSecret(after.keys.pqSecretKey)).toBe(after.keys.pqPublicKey);
    expect(statSync(join(annHome, "identity.json")).mode & 0o777).toBe(0o600);
    const backup = readdirSync(annHome).find((f) => /^identity\.bak-001\.json$/.test(f));
    expect(backup).toBeDefined();
    expect(JSON.parse(readFileSync(join(annHome, backup!), "utf8")).keys).toEqual(before.keys);
    expect(statSync(join(annHome, backup!)).mode & 0o777).toBe(0o600);
    expect(await pqKeyOf("u_ann")).toBe(after.keys.pqPublicKey);
    const rows = await grants();
    expect(rows.filter((g) => g.user_id === "u_ann").every((g) => isPqWrapped(g.wrapped_dek))).toBe(true);
    // bob has not upgraded: his grant is untouched and still opens.
    expect(rows.filter((g) => g.user_id === "u_bob").every((g) => !isPqWrapped(g.wrapped_dek))).toBe(true);
    const out = join(scratch, "ann-web.env");
    await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/B=two/);
  });

  it("running it again is harmless", async () => {
    const { teamsPqUpgradeAction } = await import("./hardening.js");
    as(annHome);
    const before = identityOf(annHome).keys;
    await teamsPqUpgradeAction({ format: "json" });
    expect(identityOf(annHome).keys).toEqual(before);
    expect(readdirSync(annHome).filter((f) => f.startsWith("identity.bak-"))).toHaveLength(1);
  });

  it("the second laptop, holding only the old half, is told exactly what to do", async () => {
    const { teamsPullAction } = await import("./teams.js");
    const { teamsPqUpgradeAction } = await import("./hardening.js");
    as(annOtherHome);
    const out = join(scratch, "ann-other.env");
    await expect(teamsPullAction("acme", "web", "prod", { env: out, format: "json" })).rejects.toThrow(/logicsrc teams key --import/);
    // It must not be able to mint a SECOND post-quantum key for the account.
    await expect(teamsPqUpgradeAction({ format: "json" })).rejects.toThrow(/already has a post-quantum key/);
    expect(await pqKeyOf("u_ann")).toBe(identityOf(annHome).keys.pqPublicKey);
  });

  it("the exported key carries both halves and reads back", async () => {
    const { exportIdentitySecret, parseIdentitySecret } = await import("./teams.js");
    const keys = identityOf(annHome).keys;
    const exported = exportIdentitySecret(keys);
    expect(exported.split(".")).toHaveLength(2);
    expect(parseIdentitySecret(exported)).toEqual({ secretKey: keys.secretKey, pqSecretKey: keys.pqSecretKey });
    expect(parseIdentitySecret(JSON.stringify({ keys }))).toEqual({ secretKey: keys.secretKey, pqSecretKey: keys.pqSecretKey });
    // The old single-key form still parses (an identity that has not upgraded).
    expect(parseIdentitySecret(keys.secretKey)).toEqual({ secretKey: keys.secretKey });
    expect(() => parseIdentitySecret(`${keys.secretKey}.nope`)).toThrow(/post-quantum half/);
  });

  it("a re-key gives new vault keys: hybrid for ann, plain for bob until he upgrades", async () => {
    const { teamsRekeyAction, teamsPqUpgradeAction } = await import("./hardening.js");
    const { teamsPullAction } = await import("./teams.js");
    const { isPqWrapped } = await import("@logicsrc/plugin-credential-sharing");
    as(annHome);
    const before = await grants();
    await teamsRekeyAction("acme", undefined, undefined, { all: true, format: "json" });
    let rows = await grants();
    for (let i = 0; i < rows.length; i++) expect(rows[i]!.wrapped_dek).not.toBe(before[i]!.wrapped_dek);
    expect(rows.filter((g) => g.user_id === "u_ann").every((g) => isPqWrapped(g.wrapped_dek))).toBe(true);
    expect(rows.filter((g) => g.user_id === "u_bob").every((g) => !isPqWrapped(g.wrapped_dek))).toBe(true);

    // bob upgrades; his existing grant is re-sealed, and the next re-key keeps it hybrid.
    as(bobHome);
    await teamsPqUpgradeAction({ format: "json" });
    rows = await grants();
    expect(rows.every((g) => isPqWrapped(g.wrapped_dek))).toBe(true);
    as(annHome);
    await teamsRekeyAction("acme", undefined, undefined, { all: true, format: "json" });
    rows = await grants();
    expect(rows.every((g) => isPqWrapped(g.wrapped_dek))).toBe(true);
    as(bobHome);
    const out = join(scratch, "bob-web.env");
    await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/A=1/);
  });

  it("a grant to an upgraded teammate is hybrid from the start", async () => {
    const { teamsGrantAction, teamsPullAction } = await import("./teams.js");
    const { isPqWrapped } = await import("@logicsrc/plugin-credential-sharing");
    as(annHome);
    await teamsGrantAction("acme", "api", "prod", "bob@example.com", "json");
    const row = (await grants()).find((g) => g.user_id === "u_bob" && g.name === "api--prod");
    expect(isPqWrapped(row!.wrapped_dek)).toBe(true);
    as(bobHome);
    const out = join(scratch, "bob-api.env");
    await teamsPullAction("acme", "api", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/C=3/);
  });

  it("a second, different post-quantum key is refused even with proof", async () => {
    const { TeamClient, generatePqKeyPair, unwrapVaultKey } = await import("@logicsrc/plugin-credential-sharing");
    const ann = new TeamClient({ apiUrl: base, token: annToken });
    const keys = identityOf(annHome).keys;
    const challenge = await ann.identityChallenge();
    const answer = Buffer.from(await unwrapVaultKey(challenge.sealed, keys, { enforcePqFloor: false }), "base64").toString("utf8");
    const { pqPublicKey } = await generatePqKeyPair();
    await expect(ann.registerPqKey({ pqPublicKey, challengeId: challenge.challengeId, answer, grants: [] })).rejects.toThrow(/already has a different post-quantum key/);
    expect(await pqKeyOf("u_ann")).toBe(keys.pqPublicKey);
  });

  it("rotate-identity replaces both halves and keeps every grant hybrid", async () => {
    const { teamsRotateIdentityAction } = await import("./hardening.js");
    const { teamsPullAction } = await import("./teams.js");
    const { isPqWrapped } = await import("@logicsrc/plugin-credential-sharing");
    as(annHome);
    const before = identityOf(annHome).keys;
    await teamsRotateIdentityAction({ format: "json" });
    const after = identityOf(annHome).keys;
    expect(after.publicKey).not.toBe(before.publicKey);
    expect(after.pqPublicKey).not.toBe(before.pqPublicKey);
    expect(await pqKeyOf("u_ann")).toBe(after.pqPublicKey);
    expect((await grants()).filter((g) => g.user_id === "u_ann").every((g) => isPqWrapped(g.wrapped_dek))).toBe(true);
    const out = join(scratch, "ann-after-rotate.env");
    await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
    expect(readFileSync(out, "utf8")).toMatch(/B=two/);
  });
});

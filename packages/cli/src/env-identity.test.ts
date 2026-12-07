import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Server } from "node:http";

/**
 * LOGICSRC_IDENTITY_KEY: an agent whose sandbox is rebuilt on every wake.
 *
 * Its files, home and config dir are gone each run; only the platform's secret
 * store survives. Before this, every wake generated a new keypair for the
 * machine key and the server refused it (the only way on was --reregister,
 * which drops every grant). With the identity in the secret store, every fresh
 * sandbox must come back as the SAME identity, write no secret to disk, never
 * orphan a grant, and never pile up keys, including across the post-quantum upgrade.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pwa = (rel: string) => pathToFileURL(join(here, "..", "..", "..", "apps", "pwa", "src", rel)).href;

type Db = { execute(stmt: string | { sql: string; args: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }> };
let db: Db;
let server: Server;
let base = "";
let annToken = "";
let createApiKey: (userId: string, name: string, opts?: Record<string, unknown>) => Promise<{ plaintext: string; row: { id: string } }>;
const scratch = mkdtempSync(join(process.env.LOGICSRC_TEST_TMP || tmpdir(), "logicsrc-env-identity-"));
const personHome = join(scratch, "person");
const saved = { ...process.env };
let wakes = 0;

function asPerson() {
  process.env.LOGICSRC_HOME = personHome;
  delete process.env.LOGICSRC_API_KEY;
  delete process.env.LOGICSRC_IDENTITY_KEY;
}
/** A brand-new sandbox: empty home, only the env vars the platform injects. */
function wake(apiKey: string, identityKey?: string): string {
  const home = join(scratch, `sandbox-${++wakes}`);
  process.env.LOGICSRC_HOME = home;
  process.env.LOGICSRC_API_KEY = apiKey;
  if (identityKey) process.env.LOGICSRC_IDENTITY_KEY = identityKey;
  else delete process.env.LOGICSRC_IDENTITY_KEY;
  return home;
}
async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return out.trim();
}
async function keyRow(id: string) {
  return (await db.execute({ sql: "SELECT public_key, pq_public_key FROM api_keys WHERE id = ?", args: [id] })).rows[0] as { public_key: string | null; pq_public_key: string | null };
}
async function grantCount(id: string): Promise<number> {
  return Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM credshare_key_grants WHERE api_key_id = ?", args: [id] })).rows[0]!.n);
}
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath ?? (e as unknown as { path: string }).path, e.name));
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  delete process.env.LOGICSRC_IDENTITY_FILE;
  ({ db } = (await import(pwa("db.mjs"))) as { db: Db });
  for (const file of ["001_auth.sql", "002_credshare.sql", "005_machine_keys.sql", "007_hardening.sql", "016_pq_identity_keys.sql"]) {
    const sql = readFileSync(fileURLToPath(pwa(join("migrations", file))), "utf8");
    for (const statement of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await db.execute(statement);
  }
  await db.execute({ sql: "INSERT INTO users (id, email, created_at) VALUES (?,?,?)", args: ["u_ann", "ann@example.com", Date.now()] });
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
  annToken = (await createApiKey("u_ann", "ann-laptop")).plaintext;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
});

describe("an agent whose sandbox is rebuilt every wake", () => {
  let apiKey = "";
  let keyId = "";
  let identityKey = "";
  const source = join(scratch, "source.env");

  it("a person pushes a vault and makes a machine key for the agent", async () => {
    const { loginAction, teamsPushAction } = await import("./teams.js");
    const { TeamClient } = await import("@logicsrc/plugin-credential-sharing");
    asPerson();
    await loginAction({ token: annToken });
    const { team } = await new TeamClient({ apiUrl: base, token: annToken }).createTeam("acme");
    writeFileSync(source, "STRIPE_KEY=sk_live_123\n");
    await teamsPushAction("acme", "web", "prod", { env: source, format: "json" });
    const made = await createApiKey("u_ann", "agent", { kind: "machine", teamId: (team as { id: string }).id, readOnly: true });
    apiKey = made.plaintext;
    keyId = made.row.id;
  });

  it("first wake: registers the key's identity and `teams key` prints it to store", async () => {
    const { prepareApiKeyAuth, teamsKeyAction } = await import("./teams.js");
    wake(apiKey);
    await prepareApiKeyAuth();
    identityKey = await captureStdout(() => teamsKeyAction());
    expect(identityKey.split(".")).toHaveLength(2); // X25519 + ML-KEM-1024
    asPerson();
    const { teamsGrantAction } = await import("./teams.js");
    await teamsGrantAction("acme", "web", "prod", undefined, "json", { key: "agent" });
    expect(await grantCount(keyId)).toBe(1);
  });

  it("a fresh sandbox WITHOUT the stored identity is refused, names the fix, and drops nothing", async () => {
    const { prepareApiKeyAuth } = await import("./teams.js");
    const before = await keyRow(keyId);
    wake(apiKey);
    await expect(prepareApiKeyAuth()).rejects.toThrow(/LOGICSRC_IDENTITY_KEY/);
    expect(await keyRow(keyId)).toEqual(before);
    expect(await grantCount(keyId)).toBe(1);
  });

  it("every fresh sandbox WITH it is the same identity, reads the vault, and writes no secret to disk", async () => {
    const { prepareApiKeyAuth, teamsPullAction } = await import("./teams.js");
    const before = await keyRow(keyId);
    for (let i = 0; i < 3; i++) {
      const home = wake(apiKey, identityKey);
      await prepareApiKeyAuth();
      const pulled = join(scratch, `pulled-${wakes}.env`);
      await teamsPullAction("acme", "web", "prod", { env: pulled, format: "json" });
      expect(readFileSync(pulled, "utf8")).toContain("STRIPE_KEY=sk_live_123");
      for (const file of filesUnder(home)) {
        const text = readFileSync(file, "utf8");
        for (const part of identityKey.split(".")) expect(text).not.toContain(part);
      }
      const stored = JSON.parse(readFileSync(join(home, "keys", `${apiKey.slice(0, 12)}.json`), "utf8"));
      expect(stored.keySource).toBe("env");
      expect(stored.keys.secretKey).toBe("");
    }
    expect(await keyRow(keyId)).toEqual(before); // no re-registration, no new keys
    expect(await grantCount(keyId)).toBe(1);
  });

  it("a different identity in LOGICSRC_IDENTITY_KEY is refused, not swapped in", async () => {
    const { prepareApiKeyAuth, exportIdentitySecret } = await import("./teams.js");
    const { generateIdentityKeyPair } = await import("@logicsrc/plugin-credential-sharing");
    const before = await keyRow(keyId);
    wake(apiKey, exportIdentitySecret(await generateIdentityKeyPair()));
    await expect(prepareApiKeyAuth()).rejects.toThrow(/not the identity registered/);
    expect(await keyRow(keyId)).toEqual(before);
    expect(await grantCount(keyId)).toBe(1);
  });

  it("the right X25519 key with a different post-quantum key is refused too", async () => {
    const { prepareApiKeyAuth, exportIdentitySecret } = await import("./teams.js");
    const { generatePqKeyPair, parseIdentitySecret } = await import("@logicsrc/plugin-credential-sharing");
    const before = await keyRow(keyId);
    const { secretKey } = parseIdentitySecret(identityKey);
    wake(apiKey, exportIdentitySecret({ secretKey, pqSecretKey: (await generatePqKeyPair()).pqSecretKey }));
    await expect(prepareApiKeyAuth()).rejects.toThrow(/different post-quantum key/);
    wake(apiKey, secretKey); // the X25519 half alone
    await expect(prepareApiKeyAuth()).rejects.toThrow(/different post-quantum key/);
    expect(await keyRow(keyId)).toEqual(before);
    expect(await grantCount(keyId)).toBe(1);
  });
});

describe("post-quantum upgrade of an identity kept in LOGICSRC_IDENTITY_KEY", () => {
  it("a classical identity gains ML-KEM-1024 in two steps, and repeating step one changes nothing", async () => {
    const { prepareApiKeyAuth } = await import("./teams.js");
    const { teamsPqUpgradeAction } = await import("./hardening.js");
    const { TeamClient, generateIdentityKeyPair } = await import("@logicsrc/plugin-credential-sharing");
    const team = (await db.execute({ sql: "SELECT id FROM credshare_teams WHERE slug = 'acme'", args: [] })).rows[0] as { id: string };
    const { plaintext, row } = await createApiKey("u_ann", "old-agent", { kind: "machine", teamId: team.id, readOnly: true });
    // Registered before post-quantum keys: X25519 only.
    const classical = await generateIdentityKeyPair();
    await new TeamClient({ apiUrl: base, token: plaintext }).uploadPublicKey(classical.publicKey);
    expect((await keyRow(row.id)).pq_public_key).toBeNull();

    wake(plaintext, classical.secretKey);
    await prepareApiKeyAuth(); // works, warns, adds nothing
    expect((await keyRow(row.id)).pq_public_key).toBeNull();

    // Step one, run twice on throwaway sandboxes: prints keys, registers nothing.
    wake(plaintext, classical.secretKey);
    const first = await captureStdout(() => teamsPqUpgradeAction({ format: "json" }));
    wake(plaintext, classical.secretKey);
    const second = await captureStdout(() => teamsPqUpgradeAction({ format: "json" }));
    expect(first).not.toBe(second);
    expect(first.split(".")[0]).toBe(classical.secretKey);
    expect((await keyRow(row.id)).pq_public_key).toBeNull();

    // Step two: the stored value is used; its public key gets registered once.
    wake(plaintext, first);
    await prepareApiKeyAuth();
    const registered = (await keyRow(row.id)).pq_public_key;
    expect(registered).toBeTruthy();
    wake(plaintext, first);
    await prepareApiKeyAuth();
    expect((await keyRow(row.id)).pq_public_key).toBe(registered);

    // The unused printout can no longer replace it.
    wake(plaintext, second);
    await expect(prepareApiKeyAuth()).rejects.toThrow(/different post-quantum key/);
    expect((await keyRow(row.id)).pq_public_key).toBe(registered);
  });
});

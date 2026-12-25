import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Server } from "node:http";
import { createVault, createVaultStore, pullVault, pushVault, unlockVault, unlockWithRecoveryKey } from "@logicsrc/opencreds";

/**
 * One recovery key for every vault, end to end against the real app routes: a
 * machine that never held the identity key opens the team vaults with nothing
 * but the account login and the personal vault's recovery key.
 */
const here = dirname(fileURLToPath(import.meta.url));
const pwa = (rel: string) => pathToFileURL(join(here, "..", "..", "..", "apps", "pwa", "src", rel)).href;
const scratch = mkdtempSync(join(process.env.LOGICSRC_TEST_TMP || tmpdir(), "logicsrc-teamkey-"));
const saved = { ...process.env };
let server: Server;
let token = "";
let recoveryKey = "";

/** One machine: its own ~/.config, so its own identity and its own copy of the vault. */
const on = (name: string) => {
  process.env.XDG_CONFIG_HOME = join(scratch, name);
  process.env.LOGICSRC_HOME = join(scratch, name, "logicsrc");
  return { vault: createVaultStore(join(scratch, name, "logicsrc", "opencreds")), identity: join(scratch, name, "logicsrc", "identity.json") };
};
const secretOf = (file: string) => JSON.parse(readFileSync(file, "utf8")).keys;

beforeAll(async () => {
  for (const k of ["LOGICSRC_API_KEY", "LOGICSRC_IDENTITY_KEY", "LOGICSRC_IDENTITY_FILE", "LOGICSRC_VAULT_SYNC", "OPENCREDS_HOME", "OPENCREDS_SESSION"]) delete process.env[k];
  process.env.DATABASE_URL = ":memory:";
  const { db } = (await import(pwa("db.mjs"))) as { db: { execute(s: unknown): Promise<unknown> } };
  const dir = fileURLToPath(pwa("migrations"));
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const st of readFileSync(join(dir, file), "utf8").split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await db.execute(st);
  }
  await db.execute({ sql: "INSERT INTO users (id, email, created_at) VALUES (?,?,?)", args: ["u_ann", "ann@example.com", Date.now()] });
  const expressModule = "express";
  const { default: express } = (await import(expressModule)) as { default: any };
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use((await import(pwa("routes/credshare.mjs"))).credshareRouter);
  app.use((await import(pwa("routes/opencreds.mjs"))).opencredsRouter);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  process.env.LOGICSRC_API = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  token = (await (await import(pwa("lib/apikey.mjs"))).createApiKey("u_ann", "laptop")).plaintext;
});

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(scratch, { recursive: true, force: true });
});

const remote = async (vault: ReturnType<typeof on>["vault"]) => (await import("./vault-sync.js")).accountRemoteFor(vault)!;
const pullTeam = async (name: string) => {
  const { teamsPullAction } = await import("./teams.js");
  const out = join(scratch, `${name}.env`);
  await teamsPullAction("acme", "web", "prod", { env: out, format: "json" });
  return readFileSync(out, "utf8");
};

describe("the personal vault's recovery key opens the team vaults", () => {
  it("keeps nothing until asked", async () => {
    const { loginAction, teamsPushAction, authedClient } = await import("./teams.js");
    const { syncTeamKey, hasTeamKeyCopy } = await import("./team-key-escrow.js");
    const { vault } = on("laptop");
    await loginAction({ token });
    await authedClient().client.createTeam("acme");
    writeFileSync(join(scratch, "in.env"), "A=1\nB=two\n");
    await teamsPushAction("acme", "web", "prod", { env: join(scratch, "in.env"), format: "json" });
    const v = await createVault("ann pw");
    recoveryKey = v.recoveryKey;
    vault.writeMeta(v.meta);
    expect(await syncTeamKey(vault, v.meta, v.userKey)).toBe("off");
    expect(hasTeamKeyCopy(vault, v.meta)).toBe(false);
    await pushVault(vault, await remote(vault), v.userKey);
  }, 60_000);

  it("teams key --save-to-vault stores it encrypted and pushes it", async () => {
    const { teamKeyVaultAction } = await import("./team-key-command.js");
    const { syncTeamKey, hasTeamKeyCopy, teamKeyId } = await import("./team-key-escrow.js");
    const { vault, identity } = on("laptop");
    await teamKeyVaultAction({ save: true }, async () => "ann pw");
    const meta = vault.readMeta()!;
    expect(hasTeamKeyCopy(vault, meta)).toBe(true);
    expect(JSON.stringify(vault.readEnvelope(teamKeyId(meta)))).not.toContain(secretOf(identity).secretKey);
    expect(await syncTeamKey(vault, meta, await unlockVault(meta, "ann pw"))).toBe("current");
  }, 60_000);

  it("a new machine with only the recovery key reads the team vault", async () => {
    const { loginAction } = await import("./teams.js");
    const { syncTeamKey } = await import("./team-key-escrow.js");
    const { vault, identity } = on("heir");
    await expect(loginAction({ token })).rejects.toThrow(/logicsrc vault recover/);
    await expect(pullTeam("before")).rejects.toThrow();
    await pullVault(vault, await remote(vault));
    const meta = vault.readMeta()!;
    expect(await syncTeamKey(vault, meta, await unlockWithRecoveryKey(meta, recoveryKey))).toBe("restored");
    expect(await pullTeam("after")).toMatch(/B=two/);
    expect(secretOf(identity).pqSecretKey).toBe(secretOf(join(scratch, "laptop", "logicsrc", "identity.json")).pqSecretKey);
  }, 60_000);

  it("after a rotation the old copy is refused, and refreshed from the machine that rotated", async () => {
    const { teamsRotateIdentityAction } = await import("./hardening.js");
    const { syncTeamKey, refreshTeamKeyCopy } = await import("./team-key-escrow.js");
    let { vault } = on("laptop");
    const key = await unlockVault(vault.readMeta()!, "ann pw");
    await teamsRotateIdentityAction({ format: "json" });
    const said: string[] = [];
    await refreshTeamKeyCopy(vault, async () => {}, (l) => said.push(l)); // vault locked
    expect(said.join()).toMatch(/OLD key.*vault unlock/);

    const heir = on("heir");
    const before = readFileSync(heir.identity, "utf8");
    expect(await syncTeamKey(heir.vault, heir.vault.readMeta()!, key)).toBe("stale");
    expect(readFileSync(heir.identity, "utf8")).toBe(before);

    ({ vault } = on("laptop"));
    expect(await syncTeamKey(vault, vault.readMeta()!, key)).toBe("saved");
    await pushVault(vault, await remote(vault), key);
    on("heir");
    await pullVault(heir.vault, await remote(heir.vault));
    expect(await syncTeamKey(heir.vault, heir.vault.readMeta()!, key)).toBe("restored");
    expect(await pullTeam("rotated")).toMatch(/A=1/);
  }, 60_000);

  it("never touches a box that acts with an API key", async () => {
    const { syncTeamKey } = await import("./team-key-escrow.js");
    const { vault } = on("laptop");
    const meta = vault.readMeta()!;
    const key = await unlockVault(meta, "ann pw");
    process.env.LOGICSRC_API_KEY = "lsk_x";
    try {
      expect(await syncTeamKey(vault, meta, key, { enable: true })).toBe("off");
    } finally {
      delete process.env.LOGICSRC_API_KEY;
    }
  }, 60_000);
});

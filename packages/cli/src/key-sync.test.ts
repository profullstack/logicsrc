import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_COMMANDS } from "./external-command.js";

const OLD = "old-secret-value-1", NEW = "new-secret-value-2";
let home: string, site: string;
const file = (n: string) => join(site, n);

/** A machine with one site, a worker with its own env file, and a docker that records what it was asked. */
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sync-"));
  site = join(home, "www", "example.test");
  mkdirSync(site, { recursive: true });
  mkdirSync(join(home, "bin"));
  writeFileSync(file("deploy.env"), "VAULT=example--prod\nVAULT_SKIP=\"LOCAL_TOKEN\"\n");
  writeFileSync(file("app.env"), `PAY_SECRET=${NEW}\nMODE=live\n`);
  writeFileSync(file("worker.env"), `# worker\nPAY_SECRET="${OLD}"\nLOCAL_TOKEN=${OLD}\nMODE=slow\nNEXT_PUBLIC_KEY=${OLD}\n`, { mode: 0o640 });
  const box = (service: string, value: string) => ({
    Name: `/example-${service}-1`, Created: "2020-01-01T00:00:00Z",
    Config: { Image: "x", Env: [`PAY_SECRET=${value}`], Labels: Object.fromEntries(Object.entries({ project: "example", service, "project.working_dir": site, "project.config_files": file("c.yml") }).map(([k, v]) => [`com.docker.compose.${k}`, v])) }
  });
  writeFileSync(join(home, "inspect.json"), JSON.stringify([box("app", NEW), box("worker", OLD)]));
  writeFileSync(join(home, "bin", "docker"), `#!/bin/sh\necho "$*" >> ${home}/calls\ncase "$*" in "ps -q") echo a b;; *--format*) echo running healthy;; inspect*) cat ${home}/inspect.json;; esac\n`, { mode: 0o755 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const values = { PAY_SECRET: NEW, LOCAL_TOKEN: NEW, MODE: "vault-mode-value", NEXT_PUBLIC_KEY: NEW };
function agent(q: object) {
  const r = spawnSync(join(BUNDLED_COMMANDS, "logicsrc-key-sync"), ["--agent"], { input: JSON.stringify(q), encoding: "utf8", env: { ...process.env, HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH}` } });
  expect(r.stderr).toBe("");
  expect(r.stdout).not.toContain(OLD);
  expect(r.stdout).not.toContain(NEW);
  return JSON.parse(r.stdout);
}
const mine = (xs: string[]) => xs.filter((x) => x.startsWith("example"));
const ups = () => readFileSync(join(home, "calls"), "utf8").split("\n").filter((l) => l.includes(" up "));

describe("key-sync on one machine", () => {
  it("names the vault each site reads", () => expect(agent({}).vaults).toContainEqual(["example--prod", ""]));
  it("a dry run reports and changes nothing", () => {
    const r = agent({ vaults: { "example--prod": values }, fix: false, hold: [] });
    expect(mine(r.files)).toEqual(["example.test/worker.env: PAY_SECRET"]);
    expect(readFileSync(file("worker.env"), "utf8")).toContain(OLD);
    expect(ups()).toEqual([]);
  });
  it("updates a worker's own env file and restarts only the stale container", () => {
    const r = agent({ vaults: { "example--prod": values }, fix: true, hold: [] });
    expect(readFileSync(file("worker.env"), "utf8")).toBe(`# worker\nPAY_SECRET=${NEW}\nLOCAL_TOKEN=${OLD}\nMODE=slow\nNEXT_PUBLIC_KEY=${OLD}\n`);
    expect(statSync(file("worker.env")).mode & 0o777).toBe(0o640);
    const backup = readdirSync(site).find((f) => f.startsWith("worker.env.bak-sync-"))!;
    expect(statSync(file(backup)).mode & 0o777).toBe(0o600);
    expect(mine(r.restarted)).toEqual(["example-worker-1: PAY_SECRET"]);
    expect(ups()).toHaveLength(1);
    expect(ups()[0]).toMatch(/--no-deps --no-build worker$/);
  });
  it("names a site it must not restart instead of hiding it", () => {
    const r = agent({ vaults: { "example--prod": values }, fix: true, hold: ["example.test"] });
    expect(mine(r.held)).toEqual(["example-worker-1: PAY_SECRET"]);
    expect(ups()).toEqual([]);
  });
  it("leaves a container alone when it is newer than every env file", () => {
    for (const f of ["app.env", "worker.env"]) utimesSync(file(f), 1, 1);
    expect(mine(agent({ vaults: { "example--prod": values }, fix: false, hold: [] }).restarted)).toEqual([]);
  });
});

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_COMMANDS, findExternalCommand, runExternalCommand } from "./external-command.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ext-"));
  for (const n of ["logicsrc-hello", "logicsrc-teams"]) {
    writeFileSync(join(dir, n), '#!/bin/sh\nexit "$1"\n');
    chmodSync(join(dir, n), 0o755);
  }
  writeFileSync(join(dir, "logicsrc-plain"), "not a program");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("logicsrc <word> -> logicsrc-<word>", () => {
  const builtIn = new Set(["teams"]);
  it("runs a program on PATH with its arguments and exit code", () => {
    const found = findExternalCommand(["hello", "7"], builtIn, dir)!;
    expect(found).toEqual({ file: join(dir, "logicsrc-hello"), args: ["7"] });
    expect(runExternalCommand(found)).toBe(7);
  });
  it("a built-in command always wins", () => expect(findExternalCommand(["teams", "list"], builtIn, dir)).toBeUndefined());
  it("ignores flags, paths, files that are not programs and relative PATH entries", () => {
    for (const word of ["--help", "../hello", "plain", "nothing", ""]) expect(findExternalCommand([word], builtIn, dir)).toBeUndefined();
    expect(findExternalCommand(["hello"], builtIn, ".:")).toBeUndefined();
  });
  it("finds the commands that ship with the CLI", () => {
    for (const word of ["rotate-keys", "newkey", "key-sync", "setpw", "box-passwords", "ssh-rotate", "kde-wallet", "boxpw", "kids-kit"])
      expect(findExternalCommand([word], new Set())?.file).toBe(join(BUNDLED_COMMANDS, `logicsrc-${word}`));
  });
  it("newkey stops when the key itself is typed as the name", () => {
    const config = join(dir, "fleet.json");
    writeFileSync(config, '{"team":"acme","boxes":[]}');
    const r = spawnSync(join(BUNDLED_COMMANDS, "logicsrc-newkey"), ["npm_" + "x".repeat(36)], { encoding: "utf8", env: { ...process.env, LOGICSRC_FLEET: config } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("STOP");
    expect(r.stderr + r.stdout).not.toContain("xxxx");
  });
  it("the shipped commands name no real machines", () => {
    const r = spawnSync(join(BUNDLED_COMMANDS, "logicsrc-boxes"), [], { encoding: "utf8", env: { ...process.env, LOGICSRC_FLEET: join(BUNDLED_COMMANDS, "fleet.example.json") } });
    expect(r.stdout.split("\n")[0]).toBe("laptop|sam|LAPTOP|boxsudo|k|laptop|wallet");
  });
});

import { describe, expect, it } from "vitest";
import { desktopRotator, type DesktopExec } from "./desktop-rotator.js";
import { DESKTOP_RECIPES } from "./desktop-recipes.js";
import { catalogSpec } from "./rotation-catalog.js";
import type { RotatorContext } from "./rotators.js";

const NEW_SECRET = "ab".repeat(32);
/** Built at run time and all one letter: shaped like a client secret, plainly not one. */
const fakeGoogle = (c: string, end: string) => ["GOCSPX", c.repeat(24) + end].join("-");
const NEW_ISSUER = "user:12345:678";

/** A host whose agent saves the given values: the key first, its companion second. */
function desk(captured: string[]) {
  const files = new Map<string, string>();
  const prompts: string[] = [];
  const exec: DesktopExec = async (_host, command, opts = {}) => {
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (command.includes("w3bs-desktop status")) return ok("Agent access: ENABLED\nInput lease: free\n");
    if (command.includes("claude -p")) {
      const p = opts.input ?? "";
      prompts.push(p);
      const paths = [...new Set([...p.matchAll(/~\/\.cache\/rot\/[a-z0-9-]+/g)].map((m) => m[0]))];
      if (p.includes("capture self-test")) files.set(paths[0]!, /value="([0-9a-f]+)"/.exec(p)![1]!);
      else if (p.startsWith("Task: rotate")) paths.forEach((f, i) => captured[i] !== undefined && files.set(f, captured[i]!));
      return ok("ROTATION_RESULT: ok\n");
    }
    const cat = /^cat (\S+)$/.exec(command);
    if (cat) return files.has(cat[1]!) ? ok(files.get(cat[1]!)) : { status: 1, stdout: "", stderr: "" };
    const shred = /^shred -u (\S+)/.exec(command);
    if (shred) files.delete(shred[1]!);
    return ok();
  };
  return { exec, files, prompts };
}

function ctx(key: string, oldValue: string, vaultValues: Record<string, string>, fetchImpl?: typeof fetch): RotatorContext {
  return { key, oldValue, vaultValues, state: {}, env: {}, fetch: fetchImpl ?? (async () => { throw new Error("no network"); }) as any, now: new Date("2026-12-30T00:00:00Z") };
}

const FIREFOX = () => ctx("FIREFOX_JWT_SECRET", "cd".repeat(32), { FIREFOX_JWT_ISSUER: "user:12345:1" });
const run = (id: string, d: ReturnType<typeof desk>) => desktopRotator(id, { host: "bonita", exec: d.exec, allowRoll: true, verifyWaitMs: 0 });

describe("store publishing keys on the desktop", () => {
  it("the catalog sends each one to its recipe; a refresh token and a retired secret stay manual", () => {
    expect(catalogSpec("FIREFOX_JWT_SECRET")).toMatchObject({ method: "desktop", recipe: "firefox-addons" });
    expect(catalogSpec("CHOCOLATEY_API_KEY")).toMatchObject({ method: "desktop", recipe: "chocolatey" });
    expect(catalogSpec("CHROME_CLIENT_SECRET")).toMatchObject({ method: "desktop", recipe: "google-oauth-client-secret" });
    expect(catalogSpec("EDGE_API_KEY")).toMatchObject({ method: "desktop", recipe: "edge-addons" });
    expect(catalogSpec("CHROME_REFRESH_TOKEN")?.method).toBe("manual");
    expect(catalogSpec("EDGE_CLIENT_SECRET")?.method).toBe("manual");
    expect(catalogSpec("GOOGLE_CLIENT_SECRET")?.method).toBe("manual");
  });

  it("every pattern accepts a key of its kind", () => {
    const ok = (id: string, v: string) => expect(new RegExp(DESKTOP_RECIPES[id]!.pattern!).test(v), id).toBe(true);
    ok("firefox-addons", NEW_SECRET);
    ok("chocolatey", "0f8fad5b-d9cb-469f-a165-70867728950e");
    ok("google-oauth-client-secret", fakeGoogle("n", "1234"));
    ok("edge-addons", "Abc123+/=Abc123+/=Abc123+/=");
  });

  it("Firefox: the issuer is captured with the secret and handed back to be stored beside it", async () => {
    const d = desk([NEW_SECRET, NEW_ISSUER]);
    const minted = await run("firefox-addons", d).mint(FIREFOX());
    expect(minted.value).toBe(NEW_SECRET);
    expect(minted.companions).toEqual({ FIREFOX_JWT_ISSUER: NEW_ISSUER });
    expect(d.prompts.join()).not.toContain(NEW_SECRET);
    await minted.revokeOld();
    expect(d.files.size).toBe(0);
  });

  it("Firefox: without the new issuer the rotation fails, and the captured secret is kept because the old one is dead", async () => {
    const d = desk([NEW_SECRET]);
    await expect(run("firefox-addons", d).mint(FIREFOX())).rejects.toThrow(/issuer was not captured.*kept in bonita:/);
    expect([...d.files.values()]).toContain(NEW_SECRET);
  });

  it("Firefox: an undone rotation keeps the only copy of the live credential", async () => {
    const d = desk([NEW_SECRET, NEW_ISSUER]);
    const minted = await run("firefox-addons", d).mint(FIREFOX());
    expect(await minted.rollback()).toMatch(/kept in bonita:/);
    expect([...d.files.values()].sort()).toEqual([NEW_SECRET, NEW_ISSUER].sort());
  });

  it("Firefox: refused when the vault has no issuer to replace", async () => {
    expect(await run("firefox-addons", desk([])).preflight(ctx("FIREFOX_JWT_SECRET", "cd".repeat(32), {}))).toMatch(/FIREFOX_JWT_ISSUER is not in the same vault/);
  });

  describe("Google client secret", () => {
    const value = fakeGoogle("n", "1234");
    const vault = { CHROME_CLIENT_ID: "123-abc.apps.googleusercontent.com", CHROME_REFRESH_TOKEN: "1//refresh" };

    it("names the client by its id, and checks the new secret with the stored refresh token before the old one goes", async () => {
      const bodies: string[] = [];
      let calls = 0;
      const fetchImpl = (async (_u: string, init: any) => {
        bodies.push(String(init.body));
        return ++calls < 3 ? new Response('{"error":"invalid_client"}', { status: 401 }) : new Response("{}", { status: 200 });
      }) as any;
      const d = desk([value]);
      const minted = await run("google-oauth-client-secret", d).mint(ctx("CHROME_CLIENT_SECRET", fakeGoogle("o", "9876"), vault, fetchImpl));
      expect(calls).toBe(3);
      expect(bodies[0]).toContain(encodeURIComponent(value));
      expect(d.prompts[0]).toContain(vault.CHROME_CLIENT_ID);
      expect(d.prompts.some((p) => p.startsWith("Task: revoke"))).toBe(false);
      await minted.revokeOld();
      const revoke = d.prompts.find((p) => p.startsWith("Task: revoke"))!;
      expect(revoke).toContain("ending in 9876");
      expect(revoke).toContain(vault.CHROME_CLIENT_ID);
    });

    it("a secret Google refuses stops the rotation with the old one untouched", async () => {
      const d = desk([value]);
      const refuse = (async () => new Response('{"error":"invalid_client"}', { status: 401 })) as any;
      await expect(run("google-oauth-client-secret", d).mint(ctx("CHROME_CLIENT_SECRET", fakeGoogle("o", "9876"), vault, refuse))).rejects.toThrow(/does not accept.*invalid_client/);
      expect(d.prompts.some((p) => p.startsWith("Task: revoke"))).toBe(false);
      expect(d.files.size).toBe(0);
    });
  });
});

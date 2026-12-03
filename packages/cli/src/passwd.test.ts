import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EmailRecoveryError,
  createItem,
  createVault,
  createVaultStore,
  encryptItem,
  enrollEmailRecovery,
  formatRecoveryCode,
  fromBase64,
  rewrapUserKey,
  unlockVault,
  unlockWithRecoveryKey,
  type EmailRecoveryClient,
  type EscrowEnrollment,
  type EscrowMaterial,
  type VaultStore
} from "@logicsrc/opencreds";
import { KeyringStore, createKeyring, openEntry, sealEntry, unlockKeyring } from "./keyring.js";
import { changeAllPasswords, keyringEscrowId, readKeyringEscrow } from "./passwd.js";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAfake\n-----END OPENSSH PRIVATE KEY-----\n";
const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIy86FQN77URkkunH3W6C28+mxsyOF5E6NrigzwAZGlz test";

let dir: string;
let vault: VaultStore;
let keyring: KeyringStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "passwd-test-"));
  vault = createVaultStore(join(dir, "vault"));
  keyring = new KeyringStore(join(dir, "keyring"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Answers prompts in order. */
const answers = (...list: string[]) => async () => {
  if (!list.length) throw new Error("unexpected prompt");
  return list.shift()!;
};

async function seed(vaultPassword: string, keyringPassword: string) {
  const v = await createVault(vaultPassword);
  vault.writeMeta(v.meta);
  const k = await createKeyring(keyringPassword);
  keyring.writeMeta(k.meta);
  keyring.write(await sealEntry(k.userKey, { name: "id_ed25519", privateKey: KEY, publicKey: PUB }));
  return { vaultRecovery: v.recoveryKey, keyringRecovery: k.recoveryKey };
}

describe("logicsrc passwd", () => {
  it("puts the vault and the keyring under one new password; stored keys still open", async () => {
    await seed("old vault pw", "old keyring pw");
    const r = await changeAllPasswords(
      { noSync: true },
      { vault, keyring, ask: answers("old vault pw", "old keyring pw"), askNew: async () => "one password", say: () => {} }
    );
    expect(r).toMatchObject({ vault: "changed", keyring: "changed" });
    await expect(unlockVault(vault.readMeta()!, "one password")).resolves.toBeInstanceOf(Uint8Array);
    await expect(unlockVault(vault.readMeta()!, "old vault pw")).rejects.toThrow();
    const kk = await unlockKeyring(keyring.readMeta()!, { passphrase: "one password" });
    await expect(unlockKeyring(keyring.readMeta()!, { passphrase: "old keyring pw" })).rejects.toThrow();
    const opened = await openEntry(kk, keyring.find("id_ed25519")!);
    expect(opened.privateKey).toBe(KEY);
  }, 60_000);

  it("tries the vault password on the keyring first, so a shared password is asked once", async () => {
    await seed("same", "same");
    const r = await changeAllPasswords(
      { noSync: true },
      { vault, keyring, ask: answers("same"), askNew: async () => "new", say: () => {} }
    );
    expect(r.keyring).toBe("changed");
  }, 60_000);

  it("falls back to the recovery keys, and those keep working afterwards", async () => {
    const { vaultRecovery, keyringRecovery } = await seed("forgotten 1", "forgotten 2");
    await changeAllPasswords(
      { noSync: true },
      { vault, keyring, ask: answers("", vaultRecovery, "", keyringRecovery), askNew: async () => "new", say: () => {} }
    );
    await expect(unlockKeyring(keyring.readMeta()!, { recoveryKey: keyringRecovery })).resolves.toBeInstanceOf(Uint8Array);
    await expect(unlockKeyring(keyring.readMeta()!, { passphrase: "new" })).resolves.toBeInstanceOf(Uint8Array);
  }, 60_000);

  it("writes nothing when the keyring cannot be opened", async () => {
    await seed("vault pw", "keyring pw");
    const before = JSON.stringify(vault.readMeta());
    await expect(
      changeAllPasswords({ noSync: true }, { vault, keyring, ask: answers("vault pw", "wrong"), askNew: async () => "new", say: () => {} })
    ).rejects.toThrow();
    expect(JSON.stringify(vault.readMeta())).toBe(before);
  }, 60_000);

  it("--reset-keyring starts a fresh keyring under the new password and returns its recovery key", async () => {
    await seed("vault pw", "lost");
    keyring.writeSync({ cloud: true });
    const r = await changeAllPasswords(
      { noSync: true, resetKeyring: true },
      { vault, keyring, ask: answers("vault pw"), askNew: async () => "new", say: () => {} }
    );
    expect(r.keyring).toBe("created");
    expect(r.keyringRecoveryKey).toBeTruthy();
    expect(keyring.readSync().cloud).toBe(true);
    await expect(unlockKeyring(keyring.readMeta()!, { passphrase: "new" })).resolves.toBeInstanceOf(Uint8Array);
  }, 60_000);

  it("keeps the keyring's key in the vault, so the next run needs the vault password only", async () => {
    await seed("vault pw", "keyring pw");
    const first = await changeAllPasswords(
      { noSync: true },
      { vault, keyring, ask: answers("vault pw", "keyring pw"), askNew: async () => "one", say: () => {} }
    );
    expect(first.keyringEscrowed).toBe(true);
    expect(vault.readEnvelope(keyringEscrowId(keyring.readMeta()!))).toBeTruthy();

    // The keyring drifts to a passphrase nobody remembers.
    const kk = await unlockKeyring(keyring.readMeta()!, { passphrase: "one" });
    keyring.writeMeta(await rewrapUserKey(keyring.readMeta()!, kk, "forgotten"));

    const second = await changeAllPasswords(
      { noSync: true },
      { vault, keyring, ask: answers("one"), askNew: async () => "two", say: () => {} }
    );
    expect(second.keyring).toBe("changed");
    const opened = await openEntry(await unlockKeyring(keyring.readMeta()!, { passphrase: "two" }), keyring.find("id_ed25519")!);
    expect(opened.privateKey).toBe(KEY);
  }, 60_000);

  it("ignores a stored key that does not open the keyring", async () => {
    await seed("vault pw", "keyring pw");
    const vaultKey = await unlockVault(vault.readMeta()!, "vault pw");
    const stranger = await createKeyring("x");
    const item = createItem("note", { name: "n", notes: JSON.stringify({ kind: "logicsrc-keyring-key", userKey: Buffer.from(stranger.userKey).toString("base64") }) });
    item.id = keyringEscrowId(keyring.readMeta()!);
    vault.writeEnvelope(await encryptItem(vaultKey, item, vault.readMeta()!.namespace));
    expect(await readKeyringEscrow(vault, vault.readMeta()!, vaultKey, keyring, keyring.readMeta()!)).toBeUndefined();
  }, 60_000);
});

/** A fake account server for email recovery: keeps S and the blob, "mails" U and one-time codes. */
function fakeRecovery() {
  let enrollment: EscrowMaterial | null = null;
  let otp: { code: string; used: boolean } | null = null;
  const inbox: string[] = [];
  const client: EmailRecoveryClient = {
    label: "fake.test",
    async status() {
      return { enrolled: Boolean(enrollment), enrolledAt: null, email: "m***@example.com", purchased: true, priceUsd: 5 };
    },
    async checkout() {
      return { url: "https://pay.test/1", priceUsd: 5 };
    },
    async enroll(p: EscrowEnrollment) {
      enrollment = { escrowBlob: p.escrowBlob, escrowIv: p.escrowIv, serverShare: p.serverShare, vaultCreatedAt: p.vaultCreatedAt };
      inbox.push(await formatRecoveryCode(fromBase64(p.userShare)));
      otp = null;
      return { enrolled: true, email: "m***@example.com" };
    },
    async start() {
      if (!enrollment) throw new EmailRecoveryError("not enrolled", 404, "not_enrolled");
      otp = { code: "12345678", used: false };
      return { sent: true, email: "m***@example.com" };
    },
    async claim(code: string) {
      if (!otp || otp.used || otp.code !== code) throw new EmailRecoveryError("Wrong one-time code", 401, "wrong_code");
      otp.used = true;
      return enrollment!;
    },
    async disable() {
      enrollment = null;
      return { disabled: true };
    }
  };
  return { client, inbox };
}

describe("logicsrc passwd --email", () => {
  async function enrolled(vaultPassword: string, keyringPassword: string) {
    const seeded = await seed(vaultPassword, keyringPassword);
    const server = fakeRecovery();
    await enrollEmailRecovery(server.client, vault.readMeta()!, await unlockVault(vault.readMeta()!, vaultPassword));
    return { ...seeded, server };
  }

  it("with every password lost: the emailed codes open the vault, the keyring is reset and refilled from ~/.ssh", async () => {
    const { server, vaultRecovery } = await enrolled("lost vault pw", "lost keyring pw");
    const sshDir = join(dir, "ssh");
    mkdirSync(sshDir);
    writeFileSync(join(sshDir, "id_ed25519"), KEY);
    writeFileSync(join(sshDir, "id_ed25519.pub"), `${PUB}\n`);
    const said: string[] = [];

    const r = await changeAllPasswords(
      { noSync: true, email: true },
      {
        vault,
        keyring,
        sshDir,
        recovery: () => server.client,
        // recovery code, one-time code, then Enter twice: keyring passphrase and recovery key both lost
        ask: answers(server.inbox[0]!, "12345678", "", ""),
        askNew: async () => "one password",
        say: (l) => said.push(l)
      }
    );

    expect(r).toMatchObject({ vault: "changed", keyring: "created", keyringEscrowed: true, emailRearmed: true, keysReimported: ["id_ed25519"], keysLost: [] });
    await expect(unlockVault(vault.readMeta()!, "one password")).resolves.toBeInstanceOf(Uint8Array);
    await expect(unlockVault(vault.readMeta()!, "lost vault pw")).rejects.toThrow();
    // A new offline recovery key; the old one is dead.
    await expect(unlockWithRecoveryKey(vault.readMeta()!, r.vaultRecoveryKey!)).resolves.toBeInstanceOf(Uint8Array);
    await expect(unlockWithRecoveryKey(vault.readMeta()!, vaultRecovery)).rejects.toThrow();
    // The key file from disk is back in the keyring, under the one password.
    const kk = await unlockKeyring(keyring.readMeta()!, { passphrase: "one password" });
    expect((await openEntry(kk, keyring.find("id_ed25519")!)).privateKey).toBe(KEY);
    // Email recovery was re-armed with a new code.
    expect(server.inbox).toHaveLength(2);
    expect(said.join("\n")).toMatch(/old keyring is kept at/);
  }, 60_000);

  it("the second time asks for nothing but the two emailed codes: the keyring opens from the vault", async () => {
    const { server } = await enrolled("vault pw", "keyring pw");
    await changeAllPasswords(
      { noSync: true },
      { vault, keyring, ask: answers("vault pw", "keyring pw"), askNew: async () => "first", say: () => {} }
    );
    const r = await changeAllPasswords(
      { noSync: true, email: true },
      { vault, keyring, recovery: () => server.client, ask: answers(server.inbox[0]!, "12345678"), askNew: async () => "second", say: () => {} }
    );
    expect(r).toMatchObject({ vault: "changed", keyring: "changed", keysReimported: [] });
    const kk = await unlockKeyring(keyring.readMeta()!, { passphrase: "second" });
    expect((await openEntry(kk, keyring.find("id_ed25519")!)).privateKey).toBe(KEY);
  }, 60_000);

  it("reports a key that is not on this machine's disk as lost from the new keyring", async () => {
    const { server } = await enrolled("a", "b");
    const r = await changeAllPasswords(
      { noSync: true, email: true },
      { vault, keyring, sshDir: join(dir, "nowhere"), recovery: () => server.client, ask: answers(server.inbox[0]!, "12345678", "", ""), askNew: async () => "n", say: () => {} }
    );
    expect(r.keysLost).toEqual(["id_ed25519"]);
    expect(r.keysReimported).toEqual([]);
  }, 60_000);

  it("changes nothing on a wrong one-time code", async () => {
    const { server } = await enrolled("a", "b");
    const before = JSON.stringify(vault.readMeta());
    await expect(
      changeAllPasswords(
        { noSync: true, email: true },
        { vault, keyring, recovery: () => server.client, ask: answers(server.inbox[0]!, "00000000"), askNew: async () => "n", say: () => {} }
      )
    ).rejects.toThrow(/one-time code/);
    expect(JSON.stringify(vault.readMeta())).toBe(before);
  }, 60_000);

  it("needs a signed-in account", async () => {
    await seed("a", "b");
    await expect(
      changeAllPasswords({ noSync: true, email: true }, { vault, keyring, recovery: () => undefined, ask: answers(), askNew: async () => "n", say: () => {} })
    ).rejects.toThrow(/logicsrc login/);
  }, 60_000);
});

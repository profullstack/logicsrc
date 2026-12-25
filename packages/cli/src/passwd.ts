import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import {
  auditEvent,
  createItem,
  createVaultStore,
  decryptItem,
  encryptItem,
  enrollEmailRecovery,
  fromBase64,
  obtainUserKeyByEmail,
  promptNewSecret,
  promptSecret,
  resetRecoveryKey,
  rewrapUserKey,
  pullVault,
  pushVault,
  stableUuid,
  toBase64,
  unlockVault,
  unlockWithRecoveryKey,
  type EmailRecoveryClient,
  type SyncRemote,
  type VaultMeta,
  type VaultStore
} from "@logicsrc/opencreds";
import { KeyringStore, createKeyring, fingerprintOf, openEntry, sealEntry, unlockKeyring, type KeyringEntry } from "./keyring.js";
import { accountKeyringRemote, syncKeyring, type KeyringRemote } from "./keyring-sync.js";
import { syncTeamKeyQuietly } from "./team-key-escrow.js";
import { accountRecoveryFor, accountRemoteFor } from "./vault-sync.js";

/**
 * `logicsrc passwd`: one password for the personal vault and the SSH keyring.
 *
 * Both are OpenCreds vaults: a random user key wrapped under a password. A
 * password change re-wraps the same user key, so not one stored item is
 * re-encrypted. The vault's sync follows a password change on its own (it
 * identifies a vault by createdAt and adopts a newer meta revision). The
 * keyring's sync compares the wrapped key itself, so after a re-wrap the
 * account copy is replaced (the `keyring sync --use-local` path): its entries
 * are the same ciphertext under the same user key.
 *
 * `--email` is the way back in with nothing remembered: the vault opens with the
 * two emailed codes (email recovery), and the keyring opens with its own key,
 * which every `passwd` run stores as an item inside the vault (the escrow below).
 * A keyring nothing can open is set aside and started fresh, and any of its keys
 * still on disk under ~/.ssh are put back into the new one.
 */

/** The vault item that holds the keyring's user key. Found by id, never by a scan. */
export const KEYRING_ESCROW_NAME = "LogicSRC keyring key (keeps `logicsrc passwd --email` able to open the keyring)";
const ESCROW_KIND = "logicsrc-keyring-key";

export function keyringEscrowId(keyringMeta: VaultMeta): string {
  return stableUuid("logicsrc-keyring-escrow", keyringMeta.createdAt ?? keyringMeta.kdfSalt);
}

/** Does this key open the keyring? True when there is no entry to try it on (nothing to lose). */
async function opensKeyring(keyring: KeyringStore, key: Uint8Array): Promise<boolean> {
  const probe = keyring.entries().find((e) => e.envelope);
  if (!probe) return true;
  try {
    await openEntry(key, probe);
    return true;
  } catch {
    return false;
  }
}

/** The keyring's user key, from the copy kept in the vault. Undefined when there is none or it is for another keyring. */
export async function readKeyringEscrow(
  vault: VaultStore,
  vaultMeta: VaultMeta,
  vaultKey: Uint8Array,
  keyring: KeyringStore,
  keyringMeta: VaultMeta
): Promise<Uint8Array | undefined> {
  const envelope = vault.readEnvelope(keyringEscrowId(keyringMeta));
  if (!envelope || envelope.deletedAt) return undefined;
  try {
    const item = await decryptItem(vaultKey, envelope, vaultMeta.namespace);
    const body = JSON.parse(item.notes || "{}") as { kind?: string; userKey?: string };
    if (body.kind !== ESCROW_KIND || !body.userKey) return undefined;
    const key = fromBase64(body.userKey);
    return (await opensKeyring(keyring, key)) ? key : undefined;
  } catch {
    return undefined;
  }
}

export async function writeKeyringEscrow(
  vault: VaultStore,
  vaultMeta: VaultMeta,
  vaultKey: Uint8Array,
  keyringMeta: VaultMeta,
  keyringKey: Uint8Array
): Promise<void> {
  const item = createItem("note", {
    name: KEYRING_ESCROW_NAME,
    notes: JSON.stringify({ kind: ESCROW_KIND, v: 1, keyringCreatedAt: keyringMeta.createdAt ?? null, userKey: toBase64(keyringKey) })
  });
  item.id = keyringEscrowId(keyringMeta);
  vault.writeEnvelope(await encryptItem(vaultKey, item, vaultMeta.namespace));
}

export interface PasswdDeps {
  vault?: VaultStore;
  keyring?: KeyringStore;
  remote?: () => KeyringRemote | undefined;
  /** The account's copy of the vault, pushed in the same run so every machine gets the new password. */
  vaultRemote?: (store: VaultStore) => SyncRemote | undefined;
  /** Email recovery for the vault (`--email`). */
  recovery?: (store: VaultStore) => EmailRecoveryClient | undefined;
  /** Test seam for the wait while a browser confirmation is pending. */
  sleep?: (ms: number) => Promise<void>;
  /** Where the keyring's key files live on disk, to refill a keyring that had to be reset. */
  sshDir?: string;
  ask?: (label: string) => Promise<string>;
  askNew?: (label: string, repeat: string) => Promise<string>;
  say?: (line: string) => void;
}

export interface PasswdResult {
  vault: "changed" | "missing";
  keyring: "changed" | "created" | "missing";
  keyringRecoveryKey?: string;
  keyringSynced: boolean;
  /** The account's copy of the vault carries the new password (other machines take it on their next sync). */
  vaultSynced: boolean;
  /** `--email`: the vault's new offline recovery key (the old one stops working). */
  vaultRecoveryKey?: string;
  /** `--email`: whether email recovery was re-armed with a new code, and where it was sent. */
  emailRearmed?: boolean;
  emailRearmedTo?: string;
  emailRearmError?: string;
  /** The account uses assisted recovery (browser confirmation, no enrollment-email code). */
  assistedRecovery?: boolean;
  /** The keyring's key is now kept in the vault, so `passwd --email` can open it next time. */
  keyringEscrowed: boolean;
  /** After a reset: keys put back from disk, and keys that were only in the old keyring. */
  keysReimported: string[];
  keysLost: string[];
}

/** Open the vault through email recovery (assisted or with the emailed recovery code). Nothing is written here. */
async function openVaultByEmail(
  vault: VaultStore,
  meta: VaultMeta,
  client: EmailRecoveryClient,
  ask: (l: string) => Promise<string>,
  say: (line: string) => void,
  sleep?: (ms: number) => Promise<void>
): Promise<{ userKey: Uint8Array; assisted: boolean }> {
  return obtainUserKeyByEmail({
    store: vault,
    meta,
    client,
    say,
    prompts: {
      recoveryCode: () => ask("Recovery code from the enrollment email: "),
      oneTimeCode: () => ask("One-time code from the email just sent: "),
      sleep
    }
  });
}

/** With `--email` the old keyring passphrase may be gone too: every prompt can be skipped, and skipping all of them means a reset. */
async function openKeyringOrGiveUp(meta: VaultMeta, ask: (l: string) => Promise<string>, say: (line: string) => void): Promise<Uint8Array | undefined> {
  say("The keyring's key is not in your vault yet, so it needs its own passphrase or recovery key this once.");
  const passphrase = await ask("Current keyring passphrase (Enter if you lost it): ");
  if (passphrase) {
    try {
      return await unlockKeyring(meta, { passphrase });
    } catch {
      say("That is not the keyring passphrase.");
    }
  }
  const recoveryKey = await ask("Keyring recovery key (Enter if you lost it too): ");
  if (recoveryKey) {
    try {
      return await unlockKeyring(meta, { recoveryKey });
    } catch {
      say("That recovery key does not open the keyring.");
    }
  }
  return undefined;
}

/** Put back, from disk, the keys a reset keyring used to hold: same file name, same fingerprint. */
async function reimportFromDisk(
  keyring: KeyringStore,
  key: Uint8Array,
  previous: KeyringEntry[],
  sshDir: string
): Promise<{ reimported: string[]; lost: string[] }> {
  const reimported: string[] = [];
  const lost: string[] = [];
  for (const entry of previous) {
    try {
      const file = join(sshDir, entry.filename);
      const publicKey = existsSync(`${file}.pub`) ? readFileSync(`${file}.pub`, "utf8").trim() : "";
      if (!existsSync(file) || !publicKey || !entry.fingerprint || fingerprintOf(publicKey) !== entry.fingerprint) {
        lost.push(entry.name);
        continue;
      }
      keyring.write(
        await sealEntry(key, {
          name: entry.name,
          privateKey: readFileSync(file, "utf8"),
          publicKey,
          type: entry.type,
          filename: entry.filename,
          comment: entry.comment
        })
      );
      reimported.push(entry.name);
    } catch {
      lost.push(entry.name);
    }
  }
  return { reimported, lost };
}

async function openVault(meta: VaultMeta, ask: (l: string) => Promise<string>): Promise<{ userKey: Uint8Array; password?: string }> {
  const password = await ask("Current vault password (Enter to use the recovery key instead): ");
  if (password) {
    try {
      return { userKey: await unlockVault(meta, password), password };
    } catch {
      throw new Error("Wrong vault password. Run again and press Enter at the prompt to use the recovery key.");
    }
  }
  const recoveryKey = await ask("Vault recovery key: ");
  try {
    return { userKey: await unlockWithRecoveryKey(meta, recoveryKey) };
  } catch {
    throw new Error("That recovery key does not open the vault.");
  }
}

async function openKeyring(
  meta: VaultMeta,
  tryFirst: string | undefined,
  ask: (l: string) => Promise<string>
): Promise<Uint8Array> {
  if (tryFirst) {
    try {
      return await unlockKeyring(meta, { passphrase: tryFirst });
    } catch {
      /* the keyring had its own passphrase; ask for it */
    }
  }
  const passphrase = await ask("Current keyring passphrase (Enter to use the keyring recovery key): ");
  if (passphrase) return unlockKeyring(meta, { passphrase });
  const recoveryKey = await ask("Keyring recovery key: ");
  return unlockKeyring(meta, { recoveryKey });
}

export async function changeAllPasswords(
  opts: { resetKeyring?: boolean; noSync?: boolean; email?: boolean },
  deps: PasswdDeps = {}
): Promise<PasswdResult> {
  const vault = deps.vault ?? createVaultStore();
  const keyring = deps.keyring ?? new KeyringStore();
  const ask = deps.ask ?? ((l: string) => promptSecret(l));
  // LOGICSRC_NEW_PASSWORD lets one script ask once and reuse the answer (for an SSH key too).
  const askNew =
    deps.askNew ?? (async (l: string, r: string) => process.env.LOGICSRC_NEW_PASSWORD || promptNewSecret(l, r));
  const say = deps.say ?? ((line: string) => console.error(line));
  const remoteFor = deps.remote ?? accountKeyringRemote;

  // 0. The account's vault first. A password set on another machine since the last
  // sync would otherwise win over the one chosen here ("the account's wins" on a
  // later pull), and a machine with no local vault yet gets one to reset.
  const vaultRemote = opts.noSync ? undefined : (deps.vaultRemote ?? accountRemoteFor)(vault);
  let pulled = false;
  if (vaultRemote) {
    try {
      await pullVault(vault, vaultRemote);
      pulled = true;
    } catch (e) {
      say(`Could not read the account's vault first (${(e as Error).message}); changing this machine's copy only.`);
    }
  }

  // 1. Open what exists, before asking for anything new.
  const vaultMeta = vault.readMeta();
  let opened: { userKey: Uint8Array; password?: string } | undefined;
  let recoveryClient: EmailRecoveryClient | undefined;
  let assistedRecovery = false;
  if (opts.email) {
    if (!vaultMeta) throw new Error("No personal vault on this machine. Run `logicsrc login` and `logicsrc vault sync` first, then this again.");
    recoveryClient = (deps.recovery ?? accountRecoveryFor)(vault);
    if (!recoveryClient) throw new Error("Email reset works through your account. Run `logicsrc login` first, then this again.");
    const viaEmail = await openVaultByEmail(vault, vaultMeta, recoveryClient, ask, say, deps.sleep);
    opened = { userKey: viaEmail.userKey };
    assistedRecovery = viaEmail.assisted;
  } else if (vaultMeta) {
    opened = await openVault(vaultMeta, ask);
  }
  if (!vaultMeta) say("No personal vault on this machine (logicsrc vault init / vault sync makes one); only the keyring changes.");

  const keyringMeta = keyring.readMeta();
  let keyringKey: Uint8Array | undefined;
  let resetKeyring = Boolean(opts.resetKeyring);
  if (keyringMeta && !resetKeyring) {
    // The copy in the vault first: with it nobody is asked for a second secret.
    if (vaultMeta && opened) keyringKey = await readKeyringEscrow(vault, vaultMeta, opened.userKey, keyring, keyringMeta);
    if (!keyringKey && opts.email) {
      keyringKey = await openKeyringOrGiveUp(keyringMeta, ask, say);
      if (!keyringKey) {
        resetKeyring = true;
        say("Nothing opens the old keyring, so it is set aside and a new one starts under the new password.");
      }
    } else if (!keyringKey) {
      keyringKey = await openKeyring(keyringMeta, opened?.password, ask);
    }
  }

  // 2. The new password, once.
  const password = await askNew("New password (one for the vault and the keyring): ", "Repeat: ");
  if (!password) throw new Error("The password cannot be empty.");

  // 3. Re-wrap. Nothing is written until both are open, so a wrong answer changes nothing.
  const result: PasswdResult = {
    vault: "missing",
    keyring: "missing",
    keyringSynced: false,
    vaultSynced: false,
    keyringEscrowed: false,
    keysReimported: [],
    keysLost: []
  };
  let currentVaultMeta = vaultMeta;
  if (vaultMeta && opened) {
    let next = await rewrapUserKey(vaultMeta, opened.userKey, password);
    if (opts.email) {
      // The same end state as `vault recover --email`: a new offline recovery key.
      const reset = await resetRecoveryKey(next, opened.userKey);
      next = reset.meta;
      result.vaultRecoveryKey = reset.recoveryKey;
    }
    vault.writeMeta(next);
    currentVaultMeta = next;
    vault.appendAudit(
      auditEvent(
        opts.email
          ? { action: "vault.recovery_reset", namespace: vaultMeta.namespace, reason: "email-recovery" }
          : { action: "vault.rekey", namespace: vaultMeta.namespace }
      )
    );
    result.vault = "changed";
  }
  let currentKeyringMeta: VaultMeta | undefined;
  if (keyringMeta && keyringKey) {
    currentKeyringMeta = await rewrapUserKey(keyringMeta, keyringKey, password);
    keyring.writeMeta(currentKeyringMeta);
    result.keyring = "changed";
  } else if (resetKeyring || !keyringMeta) {
    // backup() moves the whole dir away, sync.json included: keep the cloud
    // setting, or the fresh keyring never replaces the account's copy.
    const cloud = keyringMeta ? keyring.readSync().cloud : false;
    const previous = keyringMeta ? keyring.entries() : [];
    if (keyringMeta) say(`The old keyring is kept at ${keyring.backup()}.`);
    const created = await createKeyring(password);
    keyring.writeMeta(created.meta);
    keyring.writeSync({ ...keyring.readSync(), cloud });
    currentKeyringMeta = created.meta;
    keyringKey = created.userKey;
    result.keyring = "created";
    result.keyringRecoveryKey = created.recoveryKey;
    const refill = await reimportFromDisk(keyring, created.userKey, previous, deps.sshDir ?? join(homedir(), ".ssh"));
    result.keysReimported = refill.reimported;
    result.keysLost = refill.lost;
  }

  // Keep the keyring's key in the vault: from now on the vault's own way back in
  // (password, recovery key or email) is the keyring's too.
  if (currentVaultMeta && opened && currentKeyringMeta && keyringKey) {
    try {
      await writeKeyringEscrow(vault, currentVaultMeta, opened.userKey, currentKeyringMeta, keyringKey);
      result.keyringEscrowed = true;
    } catch (e) {
      say(`Could not store the keyring's key in the vault: ${(e as Error).message}`);
    }
  }

  // Email recovery was spent by the claim: arm it again with fresh shares.
  if (opts.email && recoveryClient && currentVaultMeta && opened) {
    try {
      // Re-armed the way it was: an account on assisted recovery stays on it.
      const enrolled = await enrollEmailRecovery(recoveryClient, currentVaultMeta, opened.userKey, { assisted: assistedRecovery });
      result.assistedRecovery = assistedRecovery;
      result.emailRearmed = Boolean(enrolled.enrolled);
      result.emailRearmedTo = enrolled.email;
    } catch (e) {
      result.emailRearmed = false;
      result.emailRearmError = (e as Error).message;
    }
  }

  // The key to the team vaults, when the vault keeps it: refresh it, or put it back on this machine.
  if (currentVaultMeta && opened && !deps.vault && vaultRemote) await syncTeamKeyQuietly(vault, currentVaultMeta, opened.userKey, say);

  // 4. The account's copies, in this same run: the reset is for everything the
  // account owns, and other machines only ever see the account's copy.
  if (result.vault === "changed" && opened && vaultRemote) {
    if (pulled) {
      try {
        await pushVault(vault, vaultRemote, opened.userKey);
        result.vaultSynced = true;
      } catch (e) {
        say(`Vault sync skipped: ${(e as Error).message}. Run: logicsrc vault sync`);
      }
    } else {
      say("Vault sync skipped. Run: logicsrc vault sync");
    }
  }
  // Replace the account's keyring copy, which still carries the old wrap.
  if (result.keyring !== "missing" && !opts.noSync && keyring.readSync().cloud) {
    const remote = remoteFor();
    if (remote) {
      try {
        await syncKeyring(keyring, remote, "use-local");
        result.keyringSynced = true;
      } catch (e) {
        say(`Keyring sync skipped: ${(e as Error).message}. Run: logicsrc keyring sync --use-local`);
      }
    }
  }
  return result;
}

export function registerPasswdCommand(program: Command): void {
  program
    .command("passwd")
    .description("One password for your personal vault and SSH keyring: asks for the current ones once, then the new one.")
    .option("--email", "Forgot everything: open the vault with the codes emailed to your account, then put the vault and the keyring under one new password")
    .option("--reset-keyring", "Start a new keyring under the new password (when its passphrase and recovery key are both lost)")
    .option("--no-sync", "Do not replace the account's keyring copy")
    .addHelpText(
      "after",
      `
Not one stored item is re-encrypted: each store's key is re-wrapped under the new
password. Your recovery keys keep working. Other machines pick up the vault
change on their next \`logicsrc vault sync\`, and the keyring change on their next
\`logicsrc keyring sync\` (no flag needed: a newer password or a reset keyring that
holds every key the machine has is taken from the account).

  logicsrc passwd            you know the current password (or have the recovery keys)
  logicsrc passwd --email    you know nothing: needs \`logicsrc login\` and email recovery
                             turned on (logicsrc vault recovery enable)

Each run stores the keyring's key as an item in your vault, so the next
\`passwd --email\` opens the keyring too. A keyring nothing can open is set aside
(not deleted) and started fresh; its keys still under ~/.ssh are put back.`
    )
    .action(async (opts: { resetKeyring?: boolean; sync?: boolean; email?: boolean }) => {
      try {
        const r = await changeAllPasswords({ resetKeyring: opts.resetKeyring, noSync: opts.sync === false, email: opts.email });
        console.error(
          `Vault: ${r.vault}${r.vaultSynced ? " (account copy updated)" : ""}. Keyring: ${r.keyring}${r.keyringSynced ? " (account copy replaced)" : ""}.`
        );
        if (r.vaultRecoveryKey) {
          console.error(`NEW VAULT RECOVERY KEY (shown once, store it offline; the old one no longer works):\n  ${r.vaultRecoveryKey}`);
        }
        if (r.keyringRecoveryKey) {
          console.error(`KEYRING RECOVERY KEY (shown once, store it offline):\n  ${r.keyringRecoveryKey}`);
        }
        if (r.keysReimported.length) console.error(`Put back into the keyring from ~/.ssh: ${r.keysReimported.join(", ")}.`);
        if (r.keysLost.length) {
          console.error(`Not on this machine's disk, so not in the new keyring: ${r.keysLost.join(", ")}. Add them where the files are: logicsrc keyring add <file>`);
        }
        if (r.keyringEscrowed) console.error("The keyring's key is stored in your vault: next time `logicsrc passwd --email` opens both.");
        if (r.emailRearmed && r.assistedRecovery) {
          console.error("Assisted recovery is armed again. You are done: next time you need the emailed one-time code and a passkey or CoinPay sign-in, nothing else.");
        } else if (r.emailRearmed) {
          console.error(`Email recovery is armed again: a NEW recovery code was emailed to ${r.emailRearmedTo ?? "your account email"}. The code you just used no longer works. You are done: that email is only the replacement to keep.`);
          console.error("Delete your email? Turn on assisted recovery so no old email is ever needed: logicsrc vault recovery enable --assisted");
        } else if (r.emailRearmError) {
          console.error(`Email recovery is OFF now and could not be re-armed (${r.emailRearmError}). Run: logicsrc vault recovery enable`);
        }
        if (r.vault === "changed" && !r.vaultSynced) console.error("Run `logicsrc vault sync` to send the vault change to your account.");
        if (r.vaultSynced || r.keyringSynced) {
          console.error("Your other machines take the new password on their next `logicsrc vault sync` and `logicsrc keyring sync`.");
        }
      } catch (e) {
        console.error((e as Error).message);
        process.exitCode = 1;
      }
    });
}

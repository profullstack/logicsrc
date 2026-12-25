import { createVaultStore, promptSecret, pullVault, pushVault, readSession, unlockVault } from "@logicsrc/opencreds";
import { describeTeamKey, refreshTeamKeyCopy, syncTeamKey } from "./team-key-escrow.js";
import { accountRecoveryFor, accountRemoteFor, defaultVaultDir } from "./vault-sync.js";

const say = (line: string) => console.error(line);

/** `logicsrc teams key --save-to-vault` and `--from-vault`. */
export async function teamKeyVaultAction(opts: { save: boolean }, ask: (label: string) => Promise<string> = promptSecret): Promise<void> {
  const vault = createVaultStore(defaultVaultDir());
  const remote = accountRemoteFor(vault);
  if (!remote) throw new Error("This needs your account and its vault sync on. Run: logicsrc login");
  await pullVault(vault, remote);
  const meta = vault.readMeta();
  if (!meta) throw new Error("You have no personal vault yet. Make one: logicsrc vault init");
  const userKey = readSession(vault.baseDir) ?? (await unlockVault(meta, await ask("Vault password: ")));

  const outcome = await syncTeamKey(vault, meta, userKey, { enable: opts.save });
  if (outcome === "off") {
    throw new Error(
      opts.save
        ? "This needs a person's login with a registered identity key, not an API key. Run: logicsrc login"
        : "Your vault keeps no identity key. On a machine that opens your team vaults, run: logicsrc teams key --save-to-vault"
    );
  }
  if (outcome === "stale") throw new Error(describeTeamKey(outcome));
  if (outcome === "saved") await pushVault(vault, remote, userKey);
  say(outcome === "current" ? "Your vault already keeps this machine's identity key. Its password and recovery key open your team vaults too." : describeTeamKey(outcome));
  if (!opts.save) return;
  const status = await accountRecoveryFor(vault)?.status().catch(() => undefined);
  if (status?.assisted) {
    say(
      "Note: assisted email recovery is on, so the server is able to open this vault, and now your team vaults with it. " +
        "To rule that out: logicsrc vault recovery enable (you then have to keep the code it emails)."
    );
  }
}

/** After rotate-identity or pq-upgrade: the vault's copy, if it keeps one, is out of date. */
export async function refreshAccountTeamKeyCopy(): Promise<void> {
  const vault = createVaultStore(defaultVaultDir());
  const remote = accountRemoteFor(vault);
  if (!remote) return;
  await refreshTeamKeyCopy(vault, async (userKey) => void (await pushVault(vault, remote, userKey)), say);
}

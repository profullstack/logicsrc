# Credential Sharing OpenSpec

Status: reference implementation available (`@logicsrc/plugin-credential-sharing`)

Slug: `credential-sharing`

## Reference Implementation

The spec below is implemented by `plugins/credential-sharing` and surfaced through
`logicsrc credentials <command>`. All four first providers (`env`, `doppler`,
`railway`, `github-secrets`) ship as provider adapters.

```bash
# List adapters and their capabilities (which can read values vs. write-only)
logicsrc credentials providers

# Inspect an endpoint — redacted key names + value fingerprints, never raw values
logicsrc credentials inspect --provider env --path .env

# Diff a source against a target without moving anything
logicsrc credentials diff --from env --from-path .env --to railway \
  --to-project <projectId> --to-config <environmentId>

# Build a plan (stored under ~/.config/logicsrc/credentials), then dry-run, then apply
logicsrc credentials plan --from env --from-path .env --to doppler \
  --to-project <project> --to-config <config>
logicsrc credentials sync --plan <planId>            # dry-run (no writes)
logicsrc credentials sync --plan <planId> --approve  # writes to the target

# Audit and reverse a run (rollback emits a NEW plan)
logicsrc credentials audit --run <runId> --format markdown
logicsrc credentials rollback --run <runId>
```

SDK usage mirrors the spec via `createCredentialEngine()` from the plugin package.

Implementation notes:
- Value fingerprints are salted SHA-256 (truncated) so two endpoints can be diffed
  without revealing values; they are equality/integrity markers, not secret storage.
- `github-secrets` is write-only for values (GitHub never returns secret values), so
  it cannot be a sync source or a value-restoring rollback target. Secret writes are
  libsodium sealed-box encrypted against the repo/org/environment public key.
- Rollback captures the target's prior values into a 0600 vault under
  `~/.config/logicsrc/` — outside any project, so there is nothing to gitignore
  and nothing lands in a repo. The only place raw values touch disk. Plans, runs, and audit records
  contain fingerprints only.

Credential Sharing is a LogicSRC OpenSpec for portable, auditable secret synchronization across local files and infrastructure providers. It is intended to replace closed, proprietary credential-sharing workflows with a provider-neutral contract.

LogicSRC defines the open objects, CLI commands, SDK calls, TUI states, PWA states, provider adapter capabilities, and audit records. External products may consume this contract, but LogicSRC does not call out to product-specific commands.

## First Providers

```txt
env
doppler
railway
github-secrets
sh1pt
ssh
```

- `.env`: read, diff, redact, and write local environment files.
- Doppler: sync project/config scoped secrets.
- Railway: sync service variables.
- GitHub Secrets: sync repository, organization, and environment secrets.
- sh1pt: sync the distribution credential vault — App Store Connect keys, Play
  service accounts, npm and Docker tokens, Cloudflare tokens.
- ssh: read and restore a local `~/.ssh` — key pairs, `config`,
  `allowed_signers` — with permission bits preserved.

`sh1pt` is the one adapter driven through a **CLI** rather than an HTTP API,
because sh1pt publishes `sh1pt secret set|get|list|rm` as the interface to its
vault and documents no REST endpoint for it. That is a transport choice inside
an adapter, which is the layer where product-specific I/O belongs; it does not
move product-specific commands into the core contract. Two consequences worth
stating:

- Values are written on the child process's **stdin**, never as argv. A secret
  passed as a command-line argument is readable by any user on the host via
  `ps` for the lifetime of the call.
- `sh1pt secret get` requires interactive confirmation and so cannot be
  scripted. The adapter is therefore write-only for values (`readValues:
  false`), exactly like `github-secrets`: it can be a sync target but never a
  source, and it supports no value-restoring rollback.

## SSH Keys

`logicsrc secrets ssh` pairs the `ssh` adapter with a team vault, so private
keys live encrypted in a vault instead of as plaintext-on-disk files guarded
only by a passphrase — the same trade Proton Pass makes with its SSH agent.

```bash
# Back up ~/.ssh (key pairs + config) into the vault for your username
logicsrc secrets ssh push profullstack           # → vault ssh--anthony
logicsrc secrets ssh push --dry-run              # show what would go up
logicsrc secrets ssh push --include authorized_keys

# See what a vault holds — paths, kinds and modes, never key bodies
logicsrc secrets ssh list profullstack

# Restore onto a new machine, permissions and all
logicsrc secrets ssh pull profullstack

# Or use the keys without ever writing them to that machine's disk
logicsrc secrets ssh agent profullstack --lifetime 3600
```

Key material is addressed by **person, not project**: the vault is
`ssh--<username>`, which `teams vaults` lists as project `ssh`, env
`<username>`. One teammate's keys therefore never land in another's restore,
and sharing a key stays a deliberate `teams grant`.

Implementation notes:

- Each file becomes one secret whose value is a JSON envelope carrying the
  relative path, permission bits, and body. The envelope exists because the
  engine only hands `write()` the secrets that CHANGED — a separate manifest
  secret would be missing from that set whenever a key's contents change but
  the file list doesn't, leaving nowhere to look up the destination path.
- Files are selected by sniffing contents, not by filename: anything holding a
  `PRIVATE KEY` block or an `ssh-*`/`ecdsa-*`/`sk-*` public key line, plus
  `config`, `config.d/*` and `allowed_signers`. `known_hosts` and
  `authorized_keys` are host-specific and access-granting, so they are only
  included when named with `--include`.
- Both directions hold back anything that would **overwrite a file that already
  differs**, and say what they skipped; `--force` opts into the overwrite. A
  restore onto a machine with its own keys is otherwise a way to lose them.
- Restores recreate the directory `0700` and chmod each file back to its
  recorded mode — `writeFileSync`'s mode applies only on create, so an existing
  world-readable key would otherwise stay world-readable.
- The adapter declares `delete: false`. Removing a local key you still need is
  unrecoverable from here, so deletions are reported and refused, never applied.
- `push` warns when a private key has **no passphrase**. It stays end-to-end
  encrypted in the vault, but everyone granted that vault gets a ready-to-use
  key.

## Core Objects

```txt
credential_provider
credential_source
credential_target
credential_key
credential_fingerprint
credential_policy
credential_diff
credential_sync_plan
credential_sync_run
credential_approval
credential_rollback
credential_audit_event
```

## CLI Spec

Command namespace:

```bash
logicsrc credentials <command>
```

Required commands:

```txt
providers
inspect
plan
diff
approve
sync
rotate
rollback
audit
export
```

`logicsrc secrets …` is an accepted alias for `logicsrc credentials …`.

Examples:

```bash
logicsrc credentials providers
logicsrc credentials plan --from env --to railway
logicsrc credentials plan --from doppler --to github-secrets
logicsrc credentials diff --from env --to doppler --redact
logicsrc credentials sync --plan cred_plan_123 --approve
logicsrc credentials audit --run cred_run_123 --format markdown
```

## Security Rules

- Raw secret values must never be printed by default.
- Audit logs should store key names, targets, timestamps, actor identity, and value fingerprints, not raw values.
- Every write operation should support dry-run mode.
- Provider adapters must declare read/write capabilities before a plan is generated.
- Destructive changes require explicit approval.
- Rollbacks must be represented as new sync plans rather than hidden mutation history.

## SDK Spec

All SDKs should expose the same conceptual API:

```txt
listCredentialProviders()
inspectCredentialSource(source)
createCredentialSyncPlan(input)
diffCredentialTargets(planId)
approveCredentialSync(planId, approval)
runCredentialSync(planId)
rollbackCredentialSync(runId)
exportCredentialAudit(runId)
```

## Provider Adapter Contract

Provider adapters implement the LogicSRC credential provider contract:

```txt
provider.id
provider.capabilities
provider.auth_requirements
provider.inspect()
provider.diff()
provider.write()
provider.rollback()
provider.audit()
```

The adapter boundary lets tools such as a PWA, TUI, CI workflow, or external CLI consume the same open standard without making LogicSRC depend on any specific product.

## Team Sharing (end-to-end encrypted)

The `team` provider adds a fifth endpoint type — a hosted, **end-to-end-encrypted**
team vault — so you can share credentials with teammates by email instead of
passing `.env` files over chat. It is addressed as `team:<team-slug>/<vault-name>`
(`endpoint.project` = team slug, `endpoint.config` = vault name).

### Trust model

The server (`commandboard-api`, routes under `/api/credshare`) is a **zero-knowledge
relay for secret values**. It stores only:

- member identity **public keys** (X25519, plus a post-quantum ML-KEM-1024 key; see below),
- the vault **data-encryption key (DEK) sealed to each member's public key**
  (`crypto_box_seal`), one wrapped copy per member,
- secret **ciphertext + nonce** (`crypto_secretbox`), plus a salted fingerprint
  for redacted diffs.

Plaintext secret values and the raw DEK never leave a member's machine. Granting a
teammate access = an existing member unwraps the DEK with their private key and
re-wraps (seals) it to the new member's public key. The private key lives only in
`~/.config/logicsrc/identity.json` (mode 0600) and is never uploaded.

### Post-quantum grants (ML-KEM-1024, CLI 0.20.0)

Secret values are encrypted with a 256-bit symmetric key (XSalsa20-Poly1305).
A quantum computer does not meaningfully weaken that: Grover's search at best
halves the exponent, which is NIST security category 5. The exposed part was the
wrap: a DEK sealed with X25519 alone can be recorded today and opened once a
large quantum computer exists.

An identity also holds a **post-quantum keypair: ML-KEM-1024** (FIPS 203,
NIST category 5, the parameter set NSA's CNSA 2.0 names for key establishment).
When a member has one, their copy of the DEK is wrapped twice and needs **both**
secret keys to open:

```
inner   = crypto_box_seal(DEK, identity X25519 public key)
ct, ss  = ML-KEM-1024.encapsulate(post-quantum public key)
key     = BLAKE2b-256("logicsrc/wrap/pq2" || ss || ct || pqPublic || identityPublic)
wrapped = "pq2." + base64(ct || nonce || secretbox(inner, nonce, key))
```

It is a hybrid by nesting: the grant holds as long as EITHER X25519 or
ML-KEM-1024 does. The inner layer also keeps the grant bound to the X25519 key
teammates pin, so a server that swaps in its own post-quantum key gains nothing.
A member with no post-quantum key still gets the plain sealed box, and old
grants still open. The post-quantum secret is stored as the 64-byte ML-KEM seed,
drawn independently of the X25519 secret. ML-KEM-1024 comes from
`@noble/post-quantum` (CLI and, bundled as `/mlkem1024.js`, the web app);
everything else from libsodium.

**What changed on 2026-12-06 (pq1 -> pq2).** The first post-quantum release
(CLI 0.19.0, 2026-12-04) used **X-Wing (X25519 + ML-KEM-768)**, the KEM libsodium
ships, under the prefix `pq1.` and context `logicsrc/wrap/pq1`. ML-KEM-768 is NIST
category 3, below the category 5 of the 256-bit value encryption, so the KEM
was the weaker link; ML-KEM-1024 closes that gap. Compatibility:

- `pq1.` grants are still **read** everywhere (CLI and web), and still written to
  a teammate whose registered key is X-Wing until their client upgrades.
- CLI 0.20.0 moves an identity holding an X-Wing key to ML-KEM-1024 **on its own**
  at the next `teams`/`secrets`/`credentials` command: new key on disk first
  (old `identity.json` copied to `identity.bak-NNN.json`, the grants being replaced
  copied to `pq-grants.bak-NNN.json`, both 0600), the X-Wing seed kept as
  `legacyPqSecretKey` so nothing becomes unopenable, then the key registered and
  every grant re-sealed as `pq2.` (each one opened again before it is sent). No
  password is involved; `LOGICSRC_PQ_AUTO_UPGRADE=off` skips it, and
  `logicsrc teams pq-upgrade` does the same by hand. Machine keys move on their
  next command and keep their grants.
- The server accepts exactly one post-quantum key change without a rotation:
  X-Wing to ML-KEM-1024, with proof of the X25519 key. Never back.
- The portable key (`logicsrc teams key`) is `<x25519>.<ml-kem-1024>` or, while
  the X-Wing seed is kept, `<x25519>.<ml-kem-1024>.<x-wing>`. Re-paste it in
  browsers and re-import it on other machines after the upgrade.

- `logicsrc teams key --save-to-vault` (CLI 0.23.0) keeps that key in your
  personal vault, so its password or recovery key opens your team vaults on any
  machine: `logicsrc login`, `logicsrc vault sync`, `logicsrc vault recover`.
  See [the trade-off](./opencreds/security.md#the-team-identity-key-kept-in-the-vault-opt-in).

**Downgrade pins (CLI 0.22.0).** Which wrap a grant gets follows the recipient
key the server hands back, so the floor has to come from local policy, not
from that answer. Once a machine has sealed a grant to an identity with
ML-KEM-1024 it never seals to that X25519 identity with X-Wing or classical
again, whatever the server offers next (pins only ratchet up; kept in
`pq-pins.json` in the logicsrc config folder, and in `localStorage` in the web
vault). The same floor is checked where a grant is **opened**: after
`teams pq-upgrade` has re-sealed and re-opened every grant an identity holds as
`pq2.`, that machine refuses any grant to it below `pq2.`.
`LOGICSRC_PQ_MIN=mlkem1024` sets a fixed floor for both sealing and opening.
Grants are still anonymous sealed boxes, so pins stop a weaker *wrap*; they do
not authenticate who wrote a grant.

**CNSA 2.0, stated honestly.** The KEM parameter set matches what CNSA 2.0
specifies for key establishment. LogicSRC as a whole is **not** CNSA 2.0
compliant and does not claim to be: values use XSalsa20-Poly1305 rather than
AES-256, hashing is BLAKE2b rather than SHA-384/512, the hybrid keeps X25519,
and the libraries are not FIPS 140-3 validated modules.

- **New identities and machine keys** get an ML-KEM-1024 key automatically.
- **An identity with no post-quantum key** adds one with `logicsrc teams pq-upgrade`,
  which re-seals every grant the member holds. That first step stays explicit,
  because other copies of the identity (a second machine, a key pasted into the
  web app) then need the full key: `logicsrc teams key` prints it,
  `logicsrc teams key --import` reads it.
- **Then re-key** (`logicsrc teams rekey <team> --all`). An upgrade re-seals the
  *same* vault keys; a grant someone recorded earlier still wraps them under the
  older scheme. A re-key issues new vault keys, so that recording opens nothing.
- `logicsrc teams pq-upgrade --status` reports your key type and how many of your
  grants are ML-KEM-1024, X-Wing or classical.

What this does not do: a secret **value** captured from an old database copy
together with its old grant stays as exposed as it was. Rotate values that
must stay secret for years (`logicsrc teams rotate-keys`). Signatures elsewhere
in LogicSRC (Ed25519) are not part of this change; they cannot be forged
retroactively, so they are a later migration.

### CLI

```bash
# One-time: log in through your browser (registers this device's identity key).
logicsrc login

# Owner: create a team, push a local .env into an encrypted vault, invite people.
# A vault is addressed as <project> <env>, stored as the vault name
# project--env (a double dash: the server slugs vault names through
# /^[a-z0-9][a-z0-9-]{0,62}$/, so a "/" would be rejected).
logicsrc teams create acme --name "Acme Inc"
logicsrc teams push acme web prod --env .env    # encrypt + upload
logicsrc teams invite acme teammate@example.com # emails an accept link

# Teammate: accept, then get granted, then pull + decrypt locally.
logicsrc login
logicsrc teams accept <token-from-email>
# …an existing member runs:  logicsrc teams grant acme web prod teammate@example.com
logicsrc teams pull acme web prod --env .env    # download + decrypt

# Link a checkout once, then use the short workflow from that directory.
# With no arguments, link interactively selects team → project → environment.
logicsrc secrets teams link
logicsrc secrets up                 # push .env to the linked default environment
logicsrc secrets down               # pull the linked default environment
logicsrc secrets down staging       # pull another env in the linked project

# Inspect / manage
logicsrc teams list
logicsrc teams members acme
logicsrc teams vaults acme
```

`secrets up` and `secrets down` require an explicit directory link and fail
before doing any network or `.env` operation when one is missing. For
automation, write the link explicitly with
`logicsrc secrets teams link acme web prod`. Links contain only the resolved
directory path and team/project/environment names; they live in the user's
LogicSRC config directory, never in the project and never contain secret values.

### Finding and exporting secrets by category

Every secret has a category, worked out from its name: `DATABASE_URL` is `db`,
`TWITTER_API_KEY` is `social`, `SSH_PORT` is `server`, `TMDB_API_KEY` is `api`.
A named service wins over a generic word, so `STRIPE_WEBHOOK_SECRET` is
`finance` (it belongs with the rest of Stripe) rather than `auth`.

```bash
logicsrc teams categories                        # the categories and what each catches
logicsrc teams categories acme                   # how many secrets acme has in each

logicsrc teams secrets acme                      # every secret NAME in every vault
logicsrc teams secrets acme --category db        # only databases (aliases work: database, sql)
logicsrc teams secrets acme -c social,api        # several at once
logicsrc teams secrets acme web prod -s stripe   # one vault, names containing "stripe"
logicsrc teams secrets acme --format csv         # names as CSV, still no values

logicsrc teams export acme --category db -o db.csv          # decrypt into a CSV
logicsrc teams export acme web prod -o web-prod.csv --yes   # one vault, no prompt
```

`secrets` never decrypts anything. `export` decrypts on your machine and writes
`team,project,env,category,key,value,updated_at`, one row per secret, mode 0600.
It asks before writing plaintext; pass `--yes` in scripts. Vaults you have no
grant for are skipped and listed rather than failing the export.

The categories are `crypto`, `ai`, `finance`, `email`, `messaging`, `social`,
`storage`, `db`, `dns`, `analytics`, `devtools`, `cloud`, `server`, `auth`,
`api`, `config` (settings that are not secrets) and `other`. The same table
filters the personal vault: `logicsrc vault list --category db`.

### Rotating a vault key

```bash
# Dry run (the default): show what a rotation would re-key and revoke.
logicsrc credentials rotate acme web prod

# Apply it.
logicsrc credentials rotate acme web prod --approve

# Every vault in the team that you can open.
logicsrc secrets rotate acme --approve
```

Rotation replaces the vault DEK, re-seals it to the members who keep access, and
re-encrypts every secret under it. **Secret values do not change** — nothing that
consumes them breaks. What changes is that every wrapped key issued before the
rotation is dead, so a copy of an old grant buys nothing.

Who keeps access:

- **`--active`** (default): only members whose team status is `active` *and* who
  hold a grant today. This is the "someone left the team" rotation — everyone
  else is revoked.
- **`--all`**: everyone holding a grant today, whatever their status. Pure
  crypto hygiene, no revocation.

A member who holds access but has never uploaded a public key cannot be re-sealed
to; they are reported under `skipped` and revoked rather than dropped silently.

Safety properties, all enforced rather than documented:

- The whole next state is applied in **one transaction**. The DEK is recoverable
  only through the grants, so a half-applied rotation — new grants over old
  ciphertext, or the reverse — would make the vault permanently unreadable.
- The server requires every submitted fingerprint to equal the stored one. It
  cannot see values, but it can prove a rotation did not swap any.
- A rotation that would leave the caller ungranted, grant nobody, or cover the
  wrong number of secrets is rejected before anything is written.

A machine API key holding the vault (see below) is re-sealed to the new key too,
unless its owner is revoked in the same rotation; a key that is not re-sealed
loses access, never keeps a stale grant.

### Machine API keys (deploy boxes and CI)

A person's key (what `logicsrc login` stores) acts as that person, with their
identity key. Logging a fresh box in with one used to upload the box's new
keypair as the person's identity, replacing the real one. A **machine key** is
the credential for a box instead:

- scoped to **one team**, and optionally to named vaults (`<project>--<env>`);
- **read-only** unless created with `--read-write` (then it may write only
  vaults it was granted), and never able to manage teams, members or grants;
- optionally **expiring**; revoked or expired keys get a 401;
- unable to mint, list or revoke keys, to read `/api/me`, or to touch the
  personal vault;
- holding its **own identity key**, generated on the box the first time a
  command runs with it and registered on the key, never on the person. The
  vault key reaches it as a grant sealed to that public key
  (`credshare_key_grants`), and every read is in the vault's audit trail
  with the key's id.

```bash
# On your machine: make the key (the secret is shown once; --out writes it 0600)
logicsrc keys create dev2-deploy --team acme --vault web--prod --expires 90d --out deploy.key

# On the box, once: creates ~/.config/logicsrc/keys/<prefix>.json (0600) and registers its public key
LOGICSRC_API_KEY=$(cat deploy.key) logicsrc whoami

# On your machine: seal the vault key to the box's key
logicsrc teams grant acme web prod --key dev2-deploy

# On the box, from then on (or store the key with: logicsrc login --api-key <key>)
LOGICSRC_API_KEY=$(cat deploy.key) logicsrc teams pull acme web prod --env .env

logicsrc keys list                 # scope, expiry, whether the box registered yet
logicsrc keys revoke dev2-deploy   # 401 from now on; its grants are deleted
```

### Agents and boxes that lose their files: `LOGICSRC_IDENTITY_KEY`

An agent sandbox rebuilt on every wake, or an ephemeral CI runner, loses
`keys/<prefix>.json` between runs. A new keypair each run would be refused
(the key already registered one), and `--reregister` drops every grant. So keep
the identity where the platform keeps secrets, not in a file:

```bash
# First run only: register, then print the key's identity and store it as a secret
LOGICSRC_API_KEY=lsk_… logicsrc whoami
LOGICSRC_API_KEY=lsk_… logicsrc teams key        # store the output as LOGICSRC_IDENTITY_KEY

# Every run after: both values come from the secret store
LOGICSRC_API_KEY=lsk_… LOGICSRC_IDENTITY_KEY=… logicsrc teams pull acme web prod --env .env
```

With `LOGICSRC_IDENTITY_KEY` set the CLI never generates or upgrades a key and
never writes a secret to disk (the key file holds only public halves). A value
that is not the registered identity, or that would swap a registered
post-quantum key for another, is refused rather than re-registered, so a
repeat on a fresh sandbox can neither orphan a grant nor pile up keys.

Post-quantum upgrade of such an identity is two steps, and only the second
touches the server: `logicsrc teams pq-upgrade` (with `LOGICSRC_IDENTITY_KEY`
set) prints the identity with an ML-KEM-1024 key added; store that in place of
the old value, and the next command run with it registers the public key. A
printout that is never stored changes nothing. Grants made before stay
classical until re-granted.

Treat a key an agent has handled as exposed: what an agent pastes into a shell
outlives the shell in its transcript. Rotate those secrets at the provider
(`logicsrc teams rotate-keys`), and re-key the vault (`logicsrc teams rekey`)
when the identity itself may have leaked.

The same keys are in the web app (**Settings ▸ API keys**: kind, team, vaults,
read-only, expiry; a vault page grants a machine key in the browser after
unlock), in the API (`GET|POST /api/keys`, `DELETE /api/keys/:id`,
`GET|POST /api/credshare/vaults/:id/key-grants`,
`DELETE /api/credshare/vaults/:id/key-grants/:keyId`), and in the MCP server
(`list_api_keys`, `create_api_key`, `revoke_api_key`, authenticated with
`LOGICSRC_API_KEY`, which must be a person's key).

`logicsrc login` picks its flow from the machine it runs on:

- **Has its own browser** → loopback OAuth-PKCE: a `127.0.0.1` listener catches
  the callback. Force it with `--web`.
- **No browser** (SSH, droplet, container, CI) → device authorization: the CLI
  prints a short code, you approve it from a browser on any other machine.
  Force it with `--device`. A loopback redirect would be useless here — the
  browser's `127.0.0.1` is not the CLI's machine.
- **Unattended** → `--api-key lsk_…` with a machine key (its own identity; see
  above), or `--token lsk_…` with a person's key from **Settings ▸ API keys**.
  `--token` given a machine key takes the `--api-key` path.

It talks to the hosted credentials app by default. Point it elsewhere (local dev,
self-hosted) with `LOGICSRC_API=http://localhost:8080 logicsrc login` or
`logicsrc login --api-url …`; the chosen origin is remembered in
`~/.config/logicsrc/identity.json` once login succeeds.

Because `team` is a normal provider, the generic sync surface works too — e.g.
`logicsrc credentials plan --from env --from-path .env --to team --to-project acme
--to-config prod`, then `diff`, `sync`, `audit`, and `rollback` behave exactly as
with the other providers.

### Server + web

- Server storage is behind a `CredShareStore` interface: an in-memory store for
  local dev/tests, and a Supabase-backed store (`SUPABASE_URL` +
  `SUPABASE_SERVICE_ROLE_KEY`) for production. Migration:
  `supabase/migrations/*_credshare.sql` (deny-by-default RLS).
- Email (login codes + invites) uses Resend when `RESEND_API_KEY` is set; without
  it, codes/tokens are returned in the API response for local use.
- `logicsrc.com/teams` is a management surface only: log in by email, view
  teams/members/vaults and invite/accept. The browser holds no private key, so it
  never decrypts — decryption happens only in the CLI.

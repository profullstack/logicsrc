#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { evaluateAccountPolicy, scoreAccountActionRisk } from "@logicsrc/account-core";
import { Command } from "commander";
import { createCredentialEngine, envApiKey, envIdentityKey, filePinStore, listCredentialProviders, logicsrcHome, readActiveKeyIdentity, setPqPinStore, type CredentialEndpoint } from "@logicsrc/plugin-credential-sharing";
import { listEmailAccountProviders } from "@logicsrc/plugin-email-accounts";
import { discoverFeeds, listFeedProviders, probeSite, renderDiscoveryOutput, validateFeed, type FeedKind, type FeedOutputFormat } from "@logicsrc/plugin-feed-discovery";
import { listSocialAccountProviders } from "@logicsrc/plugin-social-accounts";
import { renderArcadeList, renderPluginStatus, renderTui, runArcadeSession, type TaskSnapshot } from "@logicsrc/tui";
import { assertSchemaKind, parseDocument, validate } from "@logicsrc/validators";
import { getConfigValue, readConfig, setConfigValue, writeConfig } from "./config.js";
import {
  loginAction,
  logoutAction,
  whoamiAction,
  teamsCreateAction,
  teamsListAction,
  teamsInviteAction,
  teamsAcceptAction,
  teamsMembersAction,
  teamsVaultsAction,
  teamsCategoriesAction,
  teamsSecretsAction,
  teamsExportAction,
  teamsKeyAction,
  teamsGrantAction,
  teamsTuiAction,
  teamsPushAction,
  teamsPullAction,
  secretsTeamsLinkAction,
  secretsUpAction,
  secretsDownAction,
  prepareApiKeyAuth
} from "./teams.js";
import { registerKeysCommands } from "./keys.js";
import { findExternalCommand, runExternalCommand } from "./external-command.js";
import { registerKeyringCommands } from "./keyring-cmd.js";
import { registerPasswdCommand } from "./passwd.js";
import { refreshAccountTeamKeyCopy, teamKeyVaultAction } from "./team-key-command.js";
import { sshAgentAction, sshListAction, sshPullAction, sshPushAction } from "./ssh.js";
import { credentialsRotateAction } from "./rotate.js";
import { teamsQueueDueAction, teamsRotateFromQueue, teamsRotateKeysAction, teamsRotationAction, teamsRotationApproveAction, teamsRotationSetAction, teamsRotationSwitchAction } from "./rotate-keys.js";
import { autoPqUpgrade, teamsAuditAction, teamsKeyImportAction, teamsPqUpgradeAction, teamsRekeyAction, teamsRotateIdentityAction } from "./hardening.js";
import { teamsCleanAction } from "./vault-clean.js";
import { boards, tasks } from "./fixtures.js";
import { print, type OutputFormat } from "./format.js";
import { parsePositiveInteger } from "./numeric-options.js";
import { exportOpenSpecSummary, importOpenSpec, writeOpenSpecChange } from "./openspec.js";
import { registerOpenContextCommands } from "./context.js";
import { registerOpenCredsCommands } from "./creds.js";
import { registerFleetCommands } from "./fleet.js";
import { registerErrandCommands } from "./errand.js";
import { registerOntologyCommands } from "./ontology.js";
import { registerPrdCommands } from "./prd.js";
import { registerOpenMcpCommands } from "./openmcp.js";
import { registerOpenSpecDevPassthrough } from "./openspec-dev.js";
import { registerMcpCommands } from "./mcp.js";
import { defaultPluginRegistry } from "./registry.js";
import {
  GH_REPO,
  INSTALL_URL,
  fetchRemoteState,
  installHome,
  localVersion,
  readManifest,
  short,
  trackedRef,
  updateStatus
} from "./update.js";

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") {
    process.exit(0);
  }
  throw error;
});

const program = new Command();
program.enablePositionalOptions();

program
  .name("logicsrc")
  .description("LogicSRC OpenSpec CLI for schemas, boards, tasks, agents, payments, plugins, and TUI.")
  .option("--openspec", "Enable OpenSpec.dev-compatible repo-local specs, proposals, tasks, and deltas where supported.")
  .option("--openspec-only", "Restrict workflows to LogicSRC OpenSpec schemas, SDKs, MCP, CLI, TUI, and PWA contracts.")
  .option("--yolo", "Start the default AgentSwarm YOLO flow.")
  .option("--arcade [game]", "Launch Waiting Arcade while a long-running task executes.")
  .option("--waiting-arcade", "Alias for --arcade.")
  .option("--waiting-game <game>", "Alias for --arcade=<game>.")
  .option("--no-arcade", "Disable Waiting Arcade.")
  .version(localVersion());

program.action(async (options) => {
  if (!options.yolo) {
    program.outputHelp();
    return;
  }

  const arcadeGame = resolveArcadeGame(options);
  if (arcadeGame) {
    await runYoloArcade(arcadeGame);
    return;
  }

  print(
    {
      type: "logicsrc.agentswarm.session",
      status: "opening",
      mode: "yolo",
      master_agent: "agentswarm-master",
      slave_agents: ["reproduce", "patch", "review"],
      arcade: false
    },
    "json"
  );
});

program
  .command("login")
  .option("--api-url <url>", "LogicSRC credentials app URL (default: $LOGICSRC_API, else the hosted app)")
  .option("--token <lsk_key>", "Use an existing API key instead of the browser flow (CI)")
  .option("--api-key <lsk_key>", "Log this box in with a machine API key; it gets its own identity key (never yours)")
  .option("--reregister", "With --api-key: move a machine key that registered on another box here (drops its grants)")
  .option("--device", "Force the device-code flow (approve from a browser on another machine)")
  .option("--web", "Force the loopback browser flow (needs a browser on THIS machine)")
  .description("Log in via your browser for team credential sharing; registers your device identity key.")
  .action(async (options) => {
    await loginAction({ apiUrl: options.apiUrl, token: options.token, apiKey: options.apiKey, reregister: options.reregister, device: options.device, web: options.web });
  });

program.command("logout").description("Clear local auth token (keeps your identity key).").action(async () => {
  await logoutAction();
});

program.command("whoami").option("--format <format>", "table, json, or markdown", "table").description("Show current login + teams.").action(async (options) => {
  await whoamiAction(options.format as OutputFormat);
});

program
  .command("boards")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List boards.")
  .action((options) => print(boards, options.format as OutputFormat));

program
  .command("read")
  .argument("<board>", "Board path")
  .option("--limit <limit>", "Number of posts", parsePositiveInteger, 20)
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Read a board feed.")
  .action((board, options) => {
    print(
      [
        { type: "TASK", board, title: "QA checkout flow", meta: "25 USDC" },
        { type: "POST", board, title: "New agent plugin idea", meta: "4 replies" },
        { type: "RUN", board, title: "qa-agent completed task_123", meta: "completed" }
      ].slice(0, options.limit),
      options.format as OutputFormat
    );
  });

program
  .command("post")
  .argument("<board>", "Board path")
  .argument("[message]", "Post body")
  .option("--file <file>", "Read post body from a file")
  .description("Create a post.")
  .action((board, message, options) => {
    const body = options.file ? readFileSync(options.file, "utf8") : message;
    console.log(`Created post on ${board}: ${body}`);
  });

const task = program.command("task").description("Task commands.");

task
  .command("list")
  .option("--open", "Only open tasks")
  .option("--board <board>", "Filter by board")
  .option("--format <format>", "table, json, or markdown", "table")
  .action((options) => {
    const filtered = tasks.filter((item) => (!options.open || item.status === "open" || item.status === "funded") && (!options.board || item.board === options.board));
    print(filtered, options.format as OutputFormat);
  });

task
  .command("get")
  .argument("<id>", "Task id")
  .option("--raw-schema", "Print LogicSRC schema")
  .option("--format <format>", "table, json, or markdown", "table")
  .action((id, options) => {
    const item = tasks.find((entry) => entry.id === id);
    if (!item) {
      throw new Error(`Task not found: ${id}`);
    }
    print(options.rawSchema ? toTaskSchema(item) : item, options.format as OutputFormat);
  });

task
  .command("create")
  .option("--board <board>", "Board path", "/gigs")
  .option("--title <title>", "Task title", "Untitled task")
  .option("--budget <budget>", "Budget, for example 25usdc")
  .option("--schema <file>", "LogicSRC task schema file")
  .action((options) => {
    if (options.schema) {
      validateFile("task", options.schema);
    }
    console.log(`Created task "${options.title}" on ${options.board}${options.budget ? ` with budget ${options.budget}` : ""}`);
  });

task.command("validate").argument("<file>", "Task YAML or JSON file").action((file) => validateFile("task", file));
task.command("claim").argument("<id>", "Task id").action((id) => console.log(`Claimed ${id}`));
task.command("submit").argument("<id>", "Task id").option("--file <file>", "Deliverable file").action((id, options) => console.log(`Submitted ${id}${options.file ? ` with ${options.file}` : ""}`));
task.command("approve").argument("<id>", "Task id").action((id) => console.log(`Approved ${id}; escrow release requested through CoinPay.`));
task.command("reject").argument("<id>", "Task id").option("--reason <reason>", "Rejection reason").action((id, options) => console.log(`Rejected ${id}${options.reason ? `: ${options.reason}` : ""}`));
task.command("dispute").argument("<id>", "Task id").action((id) => console.log(`Opened dispute for ${id}`));

program.command("wallet").description("Show wallet balance.").action(() => {
  print({ did: process.env.COMMANDBOARD_DID || "anthony.coinpay", provider: "CoinPay", balance: "42 USDC" }, "table");
});

program.command("events").description("Listen to LogicSRC event stream.").argument("[listen]", "listen").option("--board <board>").option("--type <type>").action((_listen, options) => {
  console.log(`Listening for events${options.board ? ` on ${options.board}` : ""}${options.type ? ` of type ${options.type}` : ""}...`);
  console.log(JSON.stringify({ type: "logicsrc.event", event: "task.created", resource_id: "task_789" }));
});

const arcade = program.command("arcade").description("Play Waiting Arcade games.");

arcade.action(async () => {
  await runArcadeSession({ game: process.env.LOGICSRC_ARCADE_GAME || "hangman", standalone: true });
});

arcade.command("list").description("List built-in Waiting Arcade games.").action(() => {
  console.log(renderArcadeList());
});

arcade
  .command("play")
  .argument("[game]", "Game id or random", "hangman")
  .description("Play a standalone Waiting Arcade game.")
  .action(async (game) => {
    await runArcadeSession({ game, standalone: true });
  });

const config = program.command("config").description("Read and write LogicSRC config.");

config
  .command("get")
  .argument("<path>", "Dot-path config key")
  .description("Print a config value.")
  .action((path) => {
    console.log(JSON.stringify(getConfigValue(path), null, 2));
  });

config
  .command("set")
  .argument("<path>", "Dot-path config key")
  .argument("<value>", "JSON, boolean, number, or string value")
  .description("Set a config value.")
  .action((path, value) => {
    const next = setConfigValue(path, value);
    const file = writeConfig(next);
    console.log(`Set ${path} in ${file}`);
  });

program
  .command("agentswarm")
  .alias("agent-swarm")
  .description("Open an AgentSwarm master agent session.")
  .option("--yolo", "Start the master agent with autonomous execution enabled.")
  .option("--arcade [game]", "Launch Waiting Arcade while AgentSwarm runs.")
  .option("--waiting-arcade", "Alias for --arcade.")
  .option("--waiting-game <game>", "Alias for --arcade=<game>.")
  .option("--no-arcade", "Disable Waiting Arcade.")
  .option("--repo <repo>", "Target repository, for example profullstack/logicsrc")
  .option("--agents <agents>", "Comma-separated slave agent roles", "reproduce,patch,review")
  .option("--change <id>", "OpenSpec-compatible change id", "agentswarm-yolo")
  .option("--out <dir>", "OpenSpec-compatible output directory")
  .action(async (options) => {
    if (!options.yolo) {
      console.log("AgentSwarm is coming soon. Run `logicsrc agentswarm --yolo` to open the master agent flow.");
      return;
    }

    const slaveAgents = String(options.agents)
      .split(",")
      .map((agent) => agent.trim())
      .filter(Boolean);

    const openspecCompatible = program.opts().openspec || process.env.LOGICSRC_OPENSPEC_COMPAT === "1";
    const openspecArtifacts = openspecCompatible
      ? writeOpenSpecChange({
          id: options.change,
          title: "AgentSwarm YOLO Session",
          summary: "Open a LogicSRC AgentSwarm master agent session and coordinate scoped slave agents.",
          capability: "agentswarm",
          repo: options.repo,
          agents: slaveAgents,
          outDir: options.out
        })
      : null;

    const arcadeGame = resolveArcadeGame(options);
    if (arcadeGame) {
      await runYoloArcade(arcadeGame, options.repo);
      return;
    }

    print({
      type: "logicsrc.agentswarm.session",
      status: "opening",
      mode: "yolo",
      master_agent: "agentswarm-master",
      slave_agents: slaveAgents,
      repo: options.repo ?? null,
      openspec_compatible: openspecCompatible,
      openspec_only: program.opts().openspecOnly || process.env.LOGICSRC_OPENSPEC_ONLY === "1",
      openspec_artifacts: openspecArtifacts
    }, "json");
  });

const openspec = program
  .command("openspec")
  .description(
    "Import, export, and generate OpenSpec.dev-compatible repo-local planning artifacts; any other word " +
      "(init, list, validate, archive, show, ...) runs OpenSpec.dev's own CLI.",
  );

openspec
  .command("import")
  .argument("[root]", "OpenSpec root directory", "openspec")
  .option("--format <format>", "table, json, or markdown", "json")
  .description("Read OpenSpec.dev-style specs and changes from a repo.")
  .action((root, options) => print(importOpenSpec(root), options.format as OutputFormat));

openspec
  .command("export")
  .argument("[root]", "OpenSpec root directory", "openspec")
  .option("--out <file>", "Write a markdown summary", "logicsrc-openspec-summary.md")
  .description("Export OpenSpec.dev-style repo artifacts into a LogicSRC-readable summary.")
  .action((root, options) => {
    const outFile = exportOpenSpecSummary(importOpenSpec(root), options.out);
    console.log(`Wrote ${outFile}`);
  });

openspec
  .command("change")
  .option("--id <id>", "Change id", "logic-src-change")
  .option("--title <title>", "Change title", "LogicSRC OpenSpec Change")
  .option("--summary <summary>", "Change summary", "Describe a LogicSRC-compatible change.")
  .option("--capability <capability>", "Capability/spec id", "logicsrc")
  .option("--repo <repo>", "Target repository")
  .option("--out <dir>", "Output directory")
  .description("Create an OpenSpec.dev-style proposal/design/tasks/spec delta.")
  .action((options) => print(writeOpenSpecChange({
    id: options.id,
    title: options.title,
    summary: options.summary,
    capability: options.capability,
    repo: options.repo,
    outDir: options.out
  }), "json"));

const feeds = program.command("feeds").description("Discover, validate, probe, and export feed sources.");

feeds
  .command("discover")
  .argument("<keyword>", "Keyword, phrase, or homepage URL")
  .option("--type <type>", "Feed kind or all", "all")
  .option("--format <format>", "json, opml, rss, atom, or json-feed", "json")
  .option("--limit <limit>", "Maximum results", parsePositiveInteger, 25)
  .option("--freshness-days <days>", "Freshness window for callers that need it", parsePositiveInteger)
  .option("--include-dead-feeds", "Include feeds that fail validation")
  .option("--include-unvalidated", "Return provider candidates without validation")
  .option("--providers <providers>", "Comma-separated provider ids")
  .description("Discover canonical feed URLs by keyword.")
  .action(async (keyword, options) => {
    const response = await discoverFeeds({
      q: keyword,
      type: options.type as FeedKind | "all",
      limit: options.limit,
      freshnessDays: options.freshnessDays,
      includeDeadFeeds: Boolean(options.includeDeadFeeds),
      includeUnvalidated: Boolean(options.includeUnvalidated),
      providers: splitOption(options.providers)
    });
    console.log(renderDiscoveryOutput(response, options.format as FeedOutputFormat));
  });

feeds
  .command("validate")
  .argument("<feed-url>", "Feed URL")
  .option("--format <format>", "json, table, or markdown", "json")
  .description("Validate a feed URL with SSRF protections.")
  .action(async (feedUrl, options) => {
    const result = await validateFeed(feedUrl);
    print(result, options.format as OutputFormat);
    if (!result.ok) {
      process.exitCode = 1;
    }
  });

feeds
  .command("probe")
  .argument("<homepage-url>", "Homepage URL")
  .option("--format <format>", "json, table, or markdown", "json")
  .description("Probe a homepage for alternate feed links and common feed paths.")
  .action(async (homepageUrl, options) => {
    const result = await probeSite(homepageUrl);
    print(result, options.format as OutputFormat);
    if (result.feeds.length === 0) {
      process.exitCode = 1;
    }
  });

feeds
  .command("providers")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List feed discovery providers.")
  .action((options) => {
    print(listFeedProviders(), options.format as OutputFormat);
  });

feeds
  .command("export-opml")
  .argument("<keyword>", "Keyword or phrase")
  .option("--limit <limit>", "Maximum results", parsePositiveInteger, 100)
  .description("Discover feeds and print OPML.")
  .action(async (keyword, options) => {
    const response = await discoverFeeds({ q: keyword, limit: options.limit });
    console.log(renderDiscoveryOutput(response, "opml"));
  });

program.command("plugins").option("--format <format>", "table, json, or markdown", "table").description("Show plugin status.").action((options) => {
  const snapshot = defaultPluginRegistry().snapshot();
  print(snapshot.plugins, options.format as OutputFormat);
});

const credentials = program
  .command("credentials")
  .alias("creds")
  // `secrets` is what people reach for; keep it pointing at the same group
  // rather than growing a second, divergent surface.
  .alias("secrets")
  .description("Credential Sharing OpenSpec: portable, auditable secret sync.")
  // Commander's usage line only ever shows the first alias, so the everyday
  // spelling — `logicsrc secrets` — is only discoverable from the examples.
  .addHelpText(
    "after",
    `
Examples:
  # .env in this directory, shared with the team
  logicsrc secrets teams link                    link this directory to a team project/env
  logicsrc secrets up                            push .env to the linked environment
  logicsrc secrets down                          pull it back down
  logicsrc secrets down staging                  pull another env of the same project

  # ~/.ssh keys and config, backed up under your username
  logicsrc secrets ssh push profullstack         back up ~/.ssh to vault ssh--<you>
  logicsrc secrets ssh pull profullstack         restore it on another machine
  logicsrc secrets ssh agent profullstack        load the keys into ssh-agent, not onto disk

  # anywhere to anywhere, one plan at a time
  logicsrc secrets inspect --provider env --path .env
  logicsrc secrets plan --from env --from-path .env --to railway \\
    --to-project <projectId> --to-config <environmentId>
  logicsrc secrets sync --plan <planId>          dry run — no writes
  logicsrc secrets sync --plan <planId> --approve

Every command also answers to "credentials" and "creds". Full guide: docs/credential-sharing.md
`
  );

function endpointFromOptions(options: Record<string, unknown>, prefix: "" | "from" | "to"): CredentialEndpoint {
  const pick = (name: string) => {
    const key = prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name;
    const value = options[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  // The provider id is stored under the bare flag: options.from / options.to / options.provider.
  const providerValue = options[prefix ? prefix : "provider"];
  const provider = (typeof providerValue === "string" && providerValue.length > 0 ? providerValue : undefined) ?? (prefix === "to" ? "railway" : "env");
  return { provider, path: pick("path"), project: pick("project"), config: pick("config"), service: pick("service"), scope: pick("scope") };
}

function withEndpointOptions(command: import("commander").Command, prefix: "" | "from" | "to", help: string) {
  const flag = (name: string) => (prefix ? `--${prefix}-${name}` : `--${name}`);
  return command
    .option(`${flag("path")} <path>`, `${help} .env file path`)
    .option(`${flag("project")} <id>`, `${help} project (Doppler project, Railway projectId, GitHub owner)`)
    .option(`${flag("config")} <id>`, `${help} config (Doppler config, Railway environmentId, GitHub environment)`)
    .option(`${flag("service")} <id>`, `${help} service (Railway serviceId, GitHub repo)`)
    .option(`${flag("scope")} <scope>`, `${help} scope (GitHub: repo|org|environment)`);
}

function credentialEngine() {
  return createCredentialEngine();
}

credentials
  .command("providers")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List credential provider adapters and their capabilities.")
  .action((options) => {
    print(
      listCredentialProviders().map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        reads_values: p.capabilities.readValues,
        writes: p.capabilities.write,
        auth: p.authRequirements.join(", ") || "none"
      })),
      options.format as OutputFormat
    );
  });

const secretsTeams = credentials
  .command("teams")
  .description("Link this directory to an end-to-end-encrypted team project/environment.");

secretsTeams
  .command("link")
  .argument("[team]", "Team slug (selected interactively when omitted)")
  .argument("[project]", "Project name (selected interactively when omitted)")
  .argument("[env]", "Default environment (selected interactively when omitted)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Link the current directory to a team/project/environment.")
  .action((team, project, env, options) =>
    secretsTeamsLinkAction(team, project, env, { format: options.format as OutputFormat })
  );

credentials
  .command("up")
  .option("--env <path>", "Source .env file", ".env")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Push .env to this directory's linked team environment.")
  .action((options) => secretsUpAction({ env: options.env, format: options.format as OutputFormat }));

credentials
  .command("down")
  .argument("[env]", "Environment override within the linked project")
  .option("--env <path>", "Destination .env file", ".env")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Pull the linked team environment into .env.")
  .action((env, options) => secretsDownAction(env, { env: options.env, format: options.format as OutputFormat }));

const secretsSsh = credentials
  .command("ssh")
  .description("Back up ~/.ssh keys and config to an end-to-end-encrypted vault, keyed by username.")
  .addHelpText(
    "after",
    `
Examples:
  logicsrc secrets ssh push profullstack         back up ~/.ssh to vault ssh--<your username>
  logicsrc secrets ssh push --dry-run            show what would go up, write nothing
  logicsrc secrets ssh push --include authorized_keys
  logicsrc secrets ssh list profullstack         what the vault holds: paths, kinds, modes
  logicsrc secrets ssh pull profullstack         restore onto this machine, permissions and all
  logicsrc secrets ssh pull --force              also overwrite local files that differ
  logicsrc secrets ssh agent profullstack --lifetime 3600
  logicsrc secrets ssh pull profullstack anthony when this box logs in as someone else

The vault is ssh--<username>, so "teams vaults" lists it as project ssh, env
<username>. Key pairs, config, config.d/* and allowed_signers travel; known_hosts
and authorized_keys need --include. Nothing that would overwrite a file which
already differs is written without --force.
`
  );

const collect = (value: string, previous: string[]): string[] => [...previous, value];

/** Every ssh subcommand addresses the same `ssh--<username>` vault the same way. */
function withSshTarget(command: import("commander").Command): import("commander").Command {
  return command
    .argument("[team]", "Team slug (selected interactively when omitted)")
    .argument("[username]", "Vault owner (defaults to your local username)")
    .option("--dir <path>", "SSH directory", "~/.ssh")
    .option("--format <format>", "table, json, or markdown", "table");
}

const sshOptions = (options: Record<string, unknown>) => ({
  dir: options.dir as string,
  include: options.include as string[] | undefined,
  force: Boolean(options.force),
  dryRun: Boolean(options.dryRun),
  format: options.format as OutputFormat
});

withSshTarget(secretsSsh.command("push"))
  .option("--include <name>", "Also back up this file (authorized_keys, known_hosts…); repeatable", collect, [])
  .option("--force", "Overwrite vault copies that differ from the local file")
  .option("--dry-run", "Show what would be pushed without writing")
  .description("Push key pairs and config from ~/.ssh into the vault.")
  .action((team, username, options) => sshPushAction(team, username, sshOptions(options)));

withSshTarget(secretsSsh.command("pull"))
  .option("--force", "Overwrite local files that differ from the vault copy")
  .option("--dry-run", "Show what would be restored without writing")
  .description("Restore key pairs and config from the vault into ~/.ssh, permissions included.")
  .action((team, username, options) => sshPullAction(team, username, sshOptions(options)));

withSshTarget(secretsSsh.command("list"))
  .description("List the files an ssh vault holds — paths, kinds and modes, never key bodies.")
  .action((team, username, options) => sshListAction(team, username, sshOptions(options)));

withSshTarget(secretsSsh.command("agent"))
  .option("--lifetime <seconds>", "Forget the keys after this long (ssh-add -t)")
  .option("--dry-run", "List the keys that would be added without adding them")
  .description("Load the vault's private keys into the running ssh-agent, without writing them to disk.")
  .action((team, username, options) => sshAgentAction(team, username, { ...sshOptions(options), lifetime: options.lifetime as string | undefined }));

withEndpointOptions(
  credentials.command("inspect").requiredOption("--provider <provider>", "Provider id"),
  "",
  "Source"
)
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Inspect an endpoint: redacted key names and value fingerprints, never raw values.")
  .action(async (options) => {
    const snapshot = await credentialEngine().inspectCredentialSource(endpointFromOptions(options, ""));
    print(options.format === "json" ? snapshot : snapshot.keys, options.format as OutputFormat);
  });

withEndpointOptions(
  withEndpointOptions(
    credentials.command("diff").requiredOption("--from <provider>", "Source provider").requiredOption("--to <provider>", "Destination provider"),
    "from",
    "Source"
  ),
  "to",
  "Target"
)
  .option("--redact", "Explicitly redact values (always on; accepted for spec parity)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Diff secrets between a source and target without moving anything.")
  .action(async (options) => {
    const diff = await credentialEngine().diffCredentialEndpoints(endpointFromOptions(options, "from"), endpointFromOptions(options, "to"));
    print(options.format === "json" ? diff : diff.entries, options.format as OutputFormat);
  });

withEndpointOptions(
  withEndpointOptions(
    credentials.command("plan").requiredOption("--from <provider>", "Source provider").requiredOption("--to <provider>", "Destination provider"),
    "from",
    "Source"
  ),
  "to",
  "Target"
)
  .option("--format <format>", "table, json, or markdown", "json")
  .description("Build a redacted sync plan (stored for later approve/sync).")
  .action(async (options) => {
    const plan = await credentialEngine().createCredentialSyncPlan({
      from: endpointFromOptions(options, "from"),
      to: endpointFromOptions(options, "to")
    });
    print(plan, options.format as OutputFormat);
  });

credentials
  .command("approve")
  .requiredOption("--plan <id>", "Sync plan id")
  .option("--keys <keys>", "Comma-separated keys to approve (default: all changes)")
  .option("--format <format>", "table, json, or markdown", "json")
  .description("Record an approval for a sync plan.")
  .action((options) => {
    const approval = credentialEngine().approveCredentialSync(options.plan, { keys: splitOption(options.keys) });
    print(approval, options.format as OutputFormat);
  });

credentials
  .command("sync")
  .requiredOption("--plan <id>", "Sync plan id")
  .option("--approve", "Approve and apply the plan (writes secrets)")
  .option("--apply", "Apply the plan (alias for committing the write)")
  .option("--format <format>", "table, json, or markdown", "json")
  .description("Run a sync plan. Dry-run by default; --approve/--apply writes to the target.")
  .action(async (options) => {
    const engine = credentialEngine();
    const apply = Boolean(options.approve || options.apply);
    const approval = apply ? engine.approveCredentialSync(options.plan) : undefined;
    const run = await engine.runCredentialSync(options.plan, { dryRun: !apply, approval });
    print(run, options.format as OutputFormat);
  });

credentials
  .command("rollback")
  .requiredOption("--run <id>", "Sync run id to reverse")
  .option("--format <format>", "table, json, or markdown", "json")
  .description("Create a new sync plan that restores a run's captured pre-image.")
  .action(async (options) => {
    const plan = await credentialEngine().rollbackCredentialSync(options.run);
    print(plan, options.format as OutputFormat);
  });

credentials
  .command("audit")
  .requiredOption("--run <id>", "Sync run id")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Export the audit trail for a run (key names, targets, fingerprints, timestamps).")
  .action((options) => {
    print(credentialEngine().exportCredentialAudit(options.run), options.format as OutputFormat);
  });

credentials
  .command("rotate")
  .argument("<team>", "Team slug")
  .argument("[project]", "Project name (omit with env to rotate every vault in the team)")
  .argument("[env]", "Environment name (prod, staging, …)")
  .option("--all", "Re-seal to everyone who holds access today, whatever their member status")
  .option("--active", "Re-seal only to active members, dropping the rest (default)")
  .option("--approve", "Apply the rotation (dry run by default)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Re-key a vault: new vault key, secrets re-encrypted, values unchanged.")
  .action((team, project, env, options) =>
    credentialsRotateAction(team, project, env, {
      // --all widens the keep-list; --active is the default and needs no flag.
      scope: options.all ? "all" : "active",
      approve: Boolean(options.approve),
      format: options.format as OutputFormat
    })
  );

credentials
  .command("export")
  .requiredOption("--run <id>", "Sync run id")
  .option("--format <format>", "table, json, or markdown", "json")
  .description("Alias for audit: export a run's audit events.")
  .action((options) => {
    print(credentialEngine().exportCredentialAudit(options.run), options.format as OutputFormat);
  });

const teams = program
  .command("teams")
  .description("Share credentials with teammates by email — end-to-end encrypted team vaults.")
  .addHelpText(
    "after",
    `
Quick start (<team> is e.g. profullstack; see yours with "logicsrc teams list"):
  logicsrc login                                           once per machine
  logicsrc teams vaults <team>                             the vaults: <project>--<env>
  logicsrc teams secrets <team>                            every secret name + its category
  logicsrc teams secrets <team> --category db              filter: db, social, server, api, …
  logicsrc teams export <team> --category db -o db.csv     decrypt into a CSV
  logicsrc teams pull <team> <project> <env>               vault -> ./.env
  logicsrc teams push <team> <project> <env>               ./.env -> vault
  logicsrc teams grant <team> <project> <env> dev@example.com
  logicsrc teams key                                       your key, to read values in the web app
  logicsrc teams members <team>                            members + key fingerprints (pinned on first use)
  logicsrc teams audit <team> [project] [env]              who read what, from where
  logicsrc teams rotate-identity                           new identity key, grants re-sealed
  logicsrc teams pq-upgrade                                add a post-quantum key, grants re-sealed (--status to check)
  logicsrc teams rekey <team> --all                        new vault keys, values re-encrypted
  logicsrc teams rotation <team>                           how each secret is rotated (agents: --format json)
  logicsrc teams rotate-keys <team> [project] [env]        rotate values (dry run; --approve to write)
  logicsrc teams clean <team> <project> <env> --dead       archive dead keys to <project>--<env>-archive (dry run; --approve)

Deploy boxes and CI (a machine API key: one team, scoped vaults, read-only, its own identity):
  logicsrc keys create <name> --team <team> --vault <project>--<env> --out deploy.key
  LOGICSRC_API_KEY=$(cat deploy.key) logicsrc whoami       on the box, once
  logicsrc teams grant <team> <project> <env> --key <name> from your machine
  LOGICSRC_API_KEY=$(cat deploy.key) logicsrc teams pull <team> <project> <env> --env .env

Categories: logicsrc teams categories. Help for one command: logicsrc teams <command> --help
`
  );

teams
  .command("create")
  .argument("<slug>", "Team slug (lowercase letters, numbers, dashes)")
  .option("--name <name>", "Display name")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Create a team you own.")
  .action((slug, options) => teamsCreateAction(slug, { name: options.name, format: options.format as OutputFormat }));

teams
  .command("list")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List teams you belong to.")
  .action((options) => teamsListAction(options.format as OutputFormat));

teams
  .command("invite")
  .argument("<slug>", "Team slug")
  .argument("<email>", "Teammate email")
  .option("--role <role>", "owner | admin | member", "member")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Invite a teammate by email.")
  .action((slug, email, options) => teamsInviteAction(slug, email, { role: options.role, format: options.format as OutputFormat }));

teams
  .command("accept")
  .argument("<token>", "Invite token from your email")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Accept a team invite.")
  .action((token, options) => teamsAcceptAction(token, options.format as OutputFormat));

teams
  .command("members")
  .argument("<slug>", "Team slug")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List team members and their status.")
  .action((slug, options) => teamsMembersAction(slug, options.format as OutputFormat));

teams
  .command("vaults")
  .argument("<slug>", "Team slug")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List a team's credential vaults.")
  .action((slug, options) => teamsVaultsAction(slug, options.format as OutputFormat));

// `--category db --category api` and `--category db,api` both work.
const collectCategory = (value: string, previous: string[] = []) => [...previous, value];

teams
  .command("categories")
  .argument("[slug]", "Team slug; when given, counts that team's secrets per category")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List the secret categories you can filter by (db, social, server, api, …).")
  .addHelpText(
    "after",
    `
Examples:
  logicsrc teams categories                      the category words and what each one catches
  logicsrc teams categories profullstack         how many secrets the team has in each

The category is worked out from the secret's NAME, e.g. DATABASE_URL is db and
TWITTER_API_KEY is social. Use a category with "teams secrets" and "teams export".
`
  )
  .action((slug, options) => teamsCategoriesAction(slug, { format: options.format as OutputFormat }));

teams
  .command("secrets")
  .alias("ls")
  .argument("<slug>", "Team slug")
  .argument("[project]", "Only this project (omit for every vault in the team)")
  .argument("[env]", "Only this environment (prod, staging, …)")
  .option("-c, --category <names>", "db, social, server, api, … (comma-separated or repeated)", collectCategory)
  .option("-s, --search <text>", "only keys whose name contains this")
  .option("--format <format>", "table, json, markdown, or csv", "table")
  .description("List secret names and their category. Never decrypts or shows a value.")
  .addHelpText(
    "after",
    `
Examples:
  logicsrc teams secrets profullstack                       every secret name in the team
  logicsrc teams secrets profullstack --category db         database secrets only
  logicsrc teams secrets profullstack -c social,api         two categories at once
  logicsrc teams secrets profullstack coinpayportal prod    one vault
  logicsrc teams secrets profullstack -s stripe             names containing "stripe"
  logicsrc teams secrets profullstack --format csv > names.csv

Categories: logicsrc teams categories
`
  )
  .action((slug, project, env, options) =>
    teamsSecretsAction(slug, { project, env, category: options.category, search: options.search }, { format: options.format })
  );

teams
  .command("export")
  .argument("<slug>", "Team slug")
  .argument("[project]", "Only this project (omit for every vault in the team)")
  .argument("[env]", "Only this environment (prod, staging, …)")
  .option("-o, --out <file>", "CSV file to write, or - for stdout", "secrets.csv")
  .option("-c, --category <names>", "db, social, server, api, … (comma-separated or repeated)", collectCategory)
  .option("-s, --search <text>", "only keys whose name contains this")
  .option("-y, --yes", "skip the are-you-sure prompt (needed when not in a terminal)")
  .description("Decrypt secrets into a CSV: team,project,env,category,key,value,updated_at.")
  .addHelpText(
    "after",
    `
Examples:
  logicsrc teams export profullstack                        everything you can decrypt -> secrets.csv
  logicsrc teams export profullstack --category db -o db.csv
  logicsrc teams export profullstack coinpayportal prod -o coinpay-prod.csv
  logicsrc teams export profullstack -c social --out - --yes | less

The file holds every value in the clear (written 0600). Delete it when done:
  shred -u secrets.csv
Vaults you have no access to are skipped and listed at the end.
`
  )
  .action((slug, project, env, options) =>
    teamsExportAction(slug, { project, env, category: options.category, search: options.search }, { out: options.out, yes: options.yes })
  );

const collectList = (value: string, previous: string[] = []): string[] => [...previous, ...value.split(",").map((v) => v.trim()).filter(Boolean)];
const collectRepeat = (value: string, previous: string[] = []): string[] => [...previous, value];

teams
  .command("rotation")
  .argument("<slug>", "Team slug")
  .argument("[project]", "Only this project")
  .argument("[env]", "Only this environment")
  .option("-k, --key <names>", "only these keys (comma-separated or repeated)", collectList)
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Show how each secret value is rotated: method, instructions, which vaults share it. Never shows values.")
  .addHelpText(
    "after",
    `
Methods: random (we mint it), ssh-keygen (new ed25519 keypair), command (a CLI prints
the new value), manual (steps + url for a person or agent). Instructions come from the
key's own __ROTATE__<KEY> entry, else a built-in catalog by key name.

  logicsrc teams rotation profullstack                     every value in the team
  logicsrc teams rotation profullstack b1dz prod --format json   steps per key, for agents
`
  )
  .action((slug, project, env, options) =>
    teamsRotationAction(slug, { project, env, keys: options.key }, { format: options.format as OutputFormat })
  );

teams
  .command("rotation-set")
  .argument("<slug>", "Team slug")
  .argument("<project>", "Project name")
  .argument("<env>", "Environment name")
  .argument("<key>", "Secret name the instructions are for")
  .option("--method <method>", "random, ssh-keygen, command, manual, or identifier (OAuth client ids: never rotated)")
  .option("--json <spec>", "the whole spec as JSON instead of flags")
  .option("--format <alphabet>", "random: hex, base64, base64url, alnum (default: like the old value)")
  .option("--length <n>", "random: length in characters (default: like the old value, min 32)")
  .option("--command <cmd>", "command: shell command that prints the new value on stdout")
  .option("--url <url>", "where to rotate it (provider dashboard)")
  .option("--step <text>", "one step; repeat for several", collectRepeat)
  .option("--consumer <name>", "what reads this value and must be redeployed; repeat", collectRepeat)
  .option("--note <text>", "why, shown in the plan")
  .option("--output <format>", "table, json, or markdown", "table")
  .description("Store rotation instructions with a secret (as __ROTATE__<KEY>, encrypted, never pulled into .env).")
  .addHelpText(
    "after",
    `
Examples:
  logicsrc teams rotation-set profullstack infernet prod CRON_SECRET --method random --consumer "dev2 crontab"
  logicsrc teams rotation-set profullstack b1dz prod RESEND_API_KEY --method manual \
    --url https://resend.com/api-keys --step "Create a key named b1dz-prod" --step "Revoke the old key"
  logicsrc teams rotation-set profullstack app prod CF_TOKEN --method command --command "my-cf-mint-token"
`
  )
  .action((slug, project, env, key, options) =>
    teamsRotationSetAction(slug, project, env, key, { ...options, outputFormat: options.output as OutputFormat })
  );

for (const state of ["on", "off"] as const) {
  teams
    .command(`rotation-${state}`)
    .argument("<slug>", "Team slug")
    .argument("<project>", "Project name")
    .argument("<env>", "Environment name")
    .argument("<keys...>", "Secret names")
    .option("--format <format>", "table, json, or markdown", "table")
    .description(state === "on" ? "Let these keys be rotated again (the default for every key)." : "Never rotate these keys until rotation-on. A value shared with other vaults is off there too.")
    .action((slug, project, env, keys, options) => teamsRotationSwitchAction(slug, project, env, keys, state === "on", { format: options.format as OutputFormat }));
}

teams
  .command("rotate-keys")
  .argument("<slug>", "Team slug")
  .argument("[project]", "Only this project")
  .argument("[env]", "Only this environment")
  .option("-k, --key <names>", "only these keys (comma-separated or repeated)", collectList)
  .option("--approve", "write the new values (dry run by default)")
  .option("--set-from-stdin", "store a value you rotated by hand (exactly one --key), everywhere the old value lives")
  .option("--propagate [root]", "also rewrite, restart and health-check the sites holding the old value (default root ~/www); rolls back on failure")
  .option("--scheduled", "unattended mode: only non-disruptive random secrets and two-phase provider rotators with known consumers")
  .option("--include-disruptive", "with --scheduled: also keys that sign users out or have no overlap window (sessions, webhook secrets, database passwords); use --key to choose. For after an incident")
  .option("--allow-down", "sites already down do not block a rotation: their env files get the new value, they are not restarted")
  .option("--max <n>", "stop after n live rotations")
  .option("--exclude-site <sites>", "never rewrite or restart these sites; a value they hold is skipped (comma-separated or repeated)", collectList)
  .option("--max-sites <n>", "with --scheduled: skip values read by more than n sites (default 5)")
  .option("--report <file>", "also write the JSON results (never values) to this file, mode 600")
  .option("--desktop <ssh-host>", "W3BS Agentic Desktop Layer host for desktop keys (default: $LOGICSRC_DESKTOP_HOST)")
  .option("--allow-roll", "let desktop roll recipes run (Cloudflare Global API Key: the old key dies at once; a capture self-test runs first)")
  .option("--from-queue", "run the rotations queued on app.logicsrc.com (Rotation page / API / MCP) and report back; approved runs write only with --approve here too")
  .option("--max-runs <n>", "with --from-queue: stop after n runs")
  .option("--queue-due", "90-day policy: queue every automatic key older than the team's max age as one run awaiting approval")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Rotate secret values: automatic ones are minted and written to every vault holding the old value; manual ones come back as steps.")
  .addHelpText(
    "after",
    `
Dry run first, then apply:
  logicsrc teams rotate-keys profullstack                       plan for the whole team
  logicsrc teams rotate-keys profullstack b1dz prod --approve   rotate one vault's automatic keys
  logicsrc teams rotate-keys profullstack --key SSH_ID_ED25519 --approve
  new-key | logicsrc teams rotate-keys profullstack b1dz prod --key RESEND_API_KEY --set-from-stdin --approve
  logicsrc teams rotate-keys profullstack wx93 prod --key CRON_SECRET --propagate --approve
  logicsrc teams rotate-keys profullstack --scheduled --propagate --approve --report r.json   (the weekly job)

90-day policy (default max age 90 days): due keys wait for an owner/admin to approve
  logicsrc teams rotate-keys profullstack --queue-due          queue the overdue keys as one run
  logicsrc teams rotation-approve profullstack <run-id>        approve it (or the Rotation page)
  logicsrc teams rotate-keys profullstack --from-queue --propagate --approve   the runner rotates it

Provider rotators (method provider): resend, cloudflare-token, coinpay-api-key,
coinpay-webhook-secret, vapid, postgres-role. Each mints the new credential,
writes the vaults, redeploys consumers, health-checks them, and only then
revokes the old one; any failure restores the old value everywhere.

Desktop rotators (method desktop): openai, elevenlabs, brave-search, civitai,
cloudflare-global-api-key (roll: --allow-roll), anthropic + claude-oauth
(report-only). An agent on a W3BS Agentic Desktop Layer host (--desktop bonita)
creates the new key in the layer's agent browser, the CLI reads it over ssh,
writes the vaults, propagates, and only then has the agent revoke the old key.
A login wall comes back needs-login, a person at the desk busy: the rest go on.
  logicsrc teams rotate-keys profullstack --key OPENAI_API_KEY --desktop bonita --propagate          (dry run)
  logicsrc teams rotate-keys profullstack --from-queue --desktop bonita --propagate --approve
Runbook: https://logicsrc.com/docs/rotation

Values never print. The same value stored in other vaults (same fingerprint) is
rotated there too. Vaults you cannot decrypt are named and keep the OLD value.
After rotating: redeploy the consumers, install new SSH public keys, revoke the old values.
`
  )
  .action(async (slug, project, env, options) => {
    const common = {
      approve: Boolean(options.approve),
      format: options.format as OutputFormat,
      propagate: options.propagate === undefined ? undefined : options.propagate === true ? join(homedir(), "www") : String(options.propagate),
      scheduled: Boolean(options.scheduled),
      max: options.max === undefined ? undefined : Number(options.max),
      report: options.report,
      excludeSites: options.excludeSite,
      maxSites: options.maxSites === undefined ? undefined : Number(options.maxSites),
      desktop: options.desktop,
      allowRoll: Boolean(options.allowRoll)
    };
    if (options.queueDue) {
      if (project || env || options.key || options.fromQueue) throw new Error("--queue-due covers the whole team; run it alone.");
      await teamsQueueDueAction(slug, { format: options.format as OutputFormat });
      return;
    }
    if (options.fromQueue) {
      if (project || env || options.key || options.setFromStdin) throw new Error("--from-queue takes its keys, project and env from each queued run.");
      const reports = await teamsRotateFromQueue(slug, { ...common, maxRuns: options.maxRuns === undefined ? undefined : Number(options.maxRuns) }, {}, join(homedir(), "www"));
      if (options.format !== "table") print(reports.map(({ results: _r, ...r }) => r), options.format as OutputFormat);
      if (reports.some((r) => r.status === "failed")) process.exitCode = 1;
      return;
    }
    await teamsRotateKeysAction(slug, { project, env, keys: options.key }, {
      desktop: options.desktop,
      allowRoll: Boolean(options.allowRoll),
      approve: Boolean(options.approve),
      setFromStdin: Boolean(options.setFromStdin),
      format: options.format as OutputFormat,
      propagate: options.propagate === undefined ? undefined : options.propagate === true ? join(homedir(), "www") : String(options.propagate),
      scheduled: Boolean(options.scheduled),
      includeDisruptive: Boolean(options.includeDisruptive),
      allowDown: Boolean(options.allowDown),
      max: options.max === undefined ? undefined : Number(options.max),
      report: options.report,
      excludeSites: options.excludeSite,
      maxSites: options.maxSites === undefined ? undefined : Number(options.maxSites)
    });
  });

teams
  .command("rotation-approve")
  .argument("<slug>", "Team slug")
  .argument("<run-id>", "The awaiting-approval run (rotate-keys --queue-due prints it)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Approve a due rotation run (90-day policy): owner or admin only. The queue runner then rotates it.")
  .action(async (slug, runId, options) => { await teamsRotationApproveAction(slug, runId, { format: options.format as OutputFormat }); });

teams
  .command("clean")
  .argument("<slug>", "Team slug")
  .argument("<project>", "Project name")
  .argument("<env>", "Environment name (prod, staging, …)")
  .option("-k, --key <names>", "archive these keys (comma-separated or repeated)", collectList)
  .option("--dead", "also archive keys whose URL host (or Supabase token's project) no longer resolves")
  .option("--reason <text>", "why the --key ones are archived, kept beside them")
  .option("--approve", "move them (dry run by default)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Move stale keys out of a vault into <project>--<env>-archive. Never deletes: a key leaves only after its archived copy reads back.")
  .addHelpText(
    "after",
    `
Dry run first, then apply:
  logicsrc teams clean profullstack threatcrush prod --dead
  logicsrc teams clean profullstack threatcrush prod --dead --key SUPABASE_DB_PASSWORD --reason "old Supabase cloud project" --approve

Archived keys keep their names in the archive vault; a name already holding a
different value there gets a __<UTC stamp> suffix. Each one has an
__ARCHIVE__<NAME> entry saying where it came from, why, when and who.
Get them back: logicsrc teams pull profullstack threatcrush prod-archive --env archive.env
`
  )
  .action((slug, project, env, options) =>
    teamsCleanAction(slug, project, env, {
      keys: options.key,
      dead: Boolean(options.dead),
      approve: Boolean(options.approve),
      reason: options.reason,
      format: options.format as OutputFormat
    })
  );

teams
  .command("key")
  .description("Print this machine's identity secret key, to read vault values in the web app.")
  .addHelpText(
    "after",
    `
The web app lists secret names but decrypts values only in your browser, with
this key. Open a vault from the dashboard, paste the key, and the values open
there; the key is checked against your registered public key and never sent.

Examples:
  logicsrc teams key               print it
  logicsrc teams key | pbcopy      straight to the clipboard (macOS; wl-copy / xclip on Linux)
  logicsrc teams key --import < key   use a key copied from your other machine (must be the registered one)
  logicsrc teams key --save-to-vault  keep it in your personal vault: that vault's password and recovery
                                      key then open your team vaults too, on any machine you log in on
  logicsrc teams key --from-vault     put the key kept in your personal vault on this machine

With LOGICSRC_API_KEY set to a machine key, it prints that key's own identity
instead. On a box that loses its files between runs (an agent sandbox, an
ephemeral CI runner), store it once as LOGICSRC_IDENTITY_KEY next to
LOGICSRC_API_KEY: every later run uses the same identity, and no secret is
written to disk.
`
  )
  .option("--import", "Read an identity secret key (or identity.json) from stdin and use it on this machine")
  .option("--save-to-vault", "Keep a copy in your personal vault, so its password or recovery key opens your team vaults too")
  .option("--from-vault", "Use the copy kept in your personal vault on this machine")
  .option("--format <format>", "table, json, or markdown", "table")
  .action((options) => {
    if (options.saveToVault || options.fromVault) return teamKeyVaultAction({ save: Boolean(options.saveToVault) });
    return options.import ? teamsKeyImportAction({ format: options.format as OutputFormat }) : teamsKeyAction();
  });

teams
  .command("rotate-identity")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Replace your identity key: new keypair, every vault grant re-sealed to it, registered with proof of the current key.")
  .addHelpText(
    "after",
    `
Run it on the machine that holds your current key (the server seals a challenge
to it). The vault keys are unchanged, so if the old secret key leaked, follow
with: logicsrc teams rekey <team> --all
Other machines then import the new key: logicsrc teams key | ssh other 'logicsrc teams key --import'`
  )
  .action(async (options) => {
    await teamsRotateIdentityAction({ format: options.format as OutputFormat });
    await refreshAccountTeamKeyCopy();
  });

teams
  .command("pq-upgrade")
  .option("--status", "Only report: is a post-quantum key registered, and how many of your grants use it")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Add an ML-KEM-1024 post-quantum key to your identity (or move an X-Wing one to it) and re-seal your vault grants in the hybrid X25519 + ML-KEM-1024 wrap.")
  .addHelpText(
    "after",
    `
A vault key used to be sealed to each member with X25519 alone, which a large
quantum computer breaks. After this, your grants need a second, post-quantum
secret (ML-KEM-1024, FIPS 203, the CNSA 2.0 parameter set) to open as well.

An identity upgraded on 2026-12-04..06 holds an X-Wing (ML-KEM-768) key; CLI
0.20.0 moves it to ML-KEM-1024 on its own at the next teams command, keeping the
X-Wing seed so grants not yet re-sealed still open.

Run it on the machine that holds your identity. The previous identity.json and
the grants being replaced are copied aside first. Then:
  logicsrc teams key | ssh other 'logicsrc teams key --import'   other machines need the full key
  logicsrc teams rekey <team> --all                              new vault keys, so an old recorded grant opens nothing

New identities and machine keys get a post-quantum key without this command.

With LOGICSRC_IDENTITY_KEY set (an agent or CI box whose files do not survive),
nothing is changed or registered: it prints the identity with an ML-KEM-1024 key
added. Store that as the new LOGICSRC_IDENTITY_KEY; the next command run with it
registers the public key. Repeating it on a fresh box never orphans a grant.`
  )
  .action(async (options) => {
    await teamsPqUpgradeAction({ status: Boolean(options.status), format: options.format as OutputFormat });
    if (!options.status) await refreshAccountTeamKeyCopy();
  });

teams
  .command("rekey")
  .argument("<slug>", "Team slug")
  .argument("[project]", "Project name")
  .argument("[env]", "Environment name")
  .option("--all", "Every vault in the team you can open")
  .option("--accept-key-change <email>", "Seal to this member's (or machine key's) CHANGED key; repeat or comma-separate", collectList)
  .option("--concurrency <n>", "Vaults in flight at once (1-8)", "4")
  .option("--dry-run", "Plan only; change nothing")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("New vault key: re-encrypt every value here, re-seal to every current member and machine key (pinned keys only).")
  .addHelpText(
    "after",
    `
Values do not change. Everyone who holds the vault keeps it, under a fresh key;
anyone holding only an OLD wrapped key (or the old key itself) loses it. A push
racing the re-key is caught: the vault is re-checked afterwards and any value
written under the retired key is re-sealed under the new one.

  logicsrc teams rekey acme web prod
  logicsrc teams rekey acme --all --dry-run
  logicsrc teams rekey acme --all`
  )
  .action((slug, project, env, options) =>
    teamsRekeyAction(slug, project, env, {
      all: Boolean(options.all),
      acceptKeyChange: options.acceptKeyChange,
      concurrency: Number(options.concurrency) || 4,
      dryRun: Boolean(options.dryRun),
      format: options.format as OutputFormat
    })
  );

teams
  .command("audit")
  .argument("<slug>", "Team slug")
  .argument("[project]", "Project name (with env: one vault)")
  .argument("[env]", "Environment name")
  .option("--actor <email>", "Only this person")
  .option("--action <prefix>", "Only actions starting with this (vault:read, secrets:fetch, identity:, vault:rekey …)")
  .option("--since <when>", "24h, 7d, or a date")
  .option("--limit <n>", "Rows (max 1000)", "200")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Who read which vault key or ciphertext, when, from which IP and user agent; plus grants, re-keys and identity changes.")
  .action((slug, project, env, options) => teamsAuditAction(slug, project, env, { ...options, format: options.format as OutputFormat }));

teams
  .command("tui")
  .alias("ui")
  .option("--theme <name>", "hqtui theme name")
  .description("Browse team vaults, their secret names, who can decrypt them, and the audit trail. Read-only; values stay encrypted.")
  .action((options) => teamsTuiAction({ theme: options.theme }));

teams
  .command("grant")
  .argument("<slug>", "Team slug")
  .argument("<project>", "Project name")
  .argument("<env>", "Environment name (prod, staging, …)")
  .argument("[email]", "Teammate email to grant vault access")
  .option("--key <name>", "Grant one of your machine API keys instead of a person (name, id, or prefix)")
  .option("--accept-key-change <email>", "Their key changed since you pinned it and you have confirmed the new fingerprint with them", collectList)
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Grant a member, or a machine API key, decryption access to a vault (re-seals the vault key to their key).")
  .action((slug, project, env, email, options) => teamsGrantAction(slug, project, env, email, options.format as OutputFormat, { key: options.key, acceptKeyChange: options.acceptKeyChange }));

teams
  .command("push")
  .argument("<slug>", "Team slug")
  .argument("<project>", "Project name")
  .argument("<env>", "Environment name (prod, staging, …)")
  .option("--env <path>", "Source .env file", ".env")
  .option("--allow-signing-keys", "Push wallet keys, seed phrases or SSH keys anyway (refused by default: use `logicsrc keyring`)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Encrypt and push a local .env into a team vault (<project>--<env>). Signing keys are refused.")
  .action((slug, project, env, options) => teamsPushAction(slug, project, env, { env: options.env, format: options.format as OutputFormat, allowSigningKeys: Boolean(options.allowSigningKeys) }));

teams
  .command("pull")
  .argument("<slug>", "Team slug")
  .argument("<project>", "Project name")
  .argument("<env>", "Environment name (prod, staging, …)")
  .option("--env <path>", "Destination .env file", ".env")
  .option("--include-signing-keys", "Also write wallet keys, seed phrases and SSH keys (interactive only; withheld by default)")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Pull a team vault (<project>--<env>) and decrypt it into a local .env. Signing keys are withheld.")
  .action((slug, project, env, options) => teamsPullAction(slug, project, env, { env: options.env, format: options.format as OutputFormat, includeSigningKeys: Boolean(options.includeSigningKeys) }));

const accounts = program.command("accounts").description("Manage connected social and email accounts.");

accounts
  .command("providers")
  .option("--kind <kind>", "social or email")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List communication account providers.")
  .action((options) => {
    const providers = [...listSocialAccountProviders(), ...listEmailAccountProviders()].filter((provider) => !options.kind || provider.kind === options.kind);
    print(providers, options.format as OutputFormat);
  });

accounts
  .command("list")
  .alias("accounts")
  .option("--kind <kind>", "social or email")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List connected accounts.")
  .action((options) => {
    print([], options.format as OutputFormat);
  });

accounts
  .command("audit")
  .argument("<account-id>", "Connected account id")
  .option("--format <format>", "table, json, or markdown", "table")
  .description("List account audit events.")
  .action((accountId, options) => {
    print({ account_id: accountId, events: [], note: "Account audit persistence is not wired yet." }, options.format as OutputFormat);
  });

const social = program.command("social").description("Manage social account providers and draft/publish flows.");

social.command("providers").option("--format <format>", "table, json, or markdown", "table").description("List social account providers.").action((options) => {
  print(listSocialAccountProviders(), options.format as OutputFormat);
});

social.command("accounts").option("--format <format>", "table, json, or markdown", "table").description("List connected social accounts.").action((options) => {
  print([], options.format as OutputFormat);
});

social
  .command("post")
  .argument("<account-id>", "Connected social account id")
  .requiredOption("--text <text>", "Post text")
  .option("--dry-run", "Evaluate without publishing", false)
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Request or dry-run a social post publish.")
  .action((accountId, options) => {
    const riskScore = scoreAccountActionRisk({ action: "social:post:publish" });
    const decision = evaluateAccountPolicy({
      action: "social:post:publish",
      dryRun: Boolean(options.dryRun),
      riskScore,
      grant: {
        id: "dry_run_grant",
        accountId,
        principal: { type: "user", id: process.env.COMMANDBOARD_DID || "local-user" },
        permissions: ["social:post:publish"],
        policy: [],
        createdAt: new Date(0).toISOString()
      }
    });

    print(
      {
        provider: "unknown",
        account_id: accountId,
        action: "social:post:publish",
        dry_run: Boolean(options.dryRun),
        scopes_required: ["social:post:publish"],
        policy_decision: decision.decision,
        risk_score: decision.riskScore,
        payload_preview: { text: options.text }
      },
      options.format as OutputFormat
    );
  });

const email = program.command("email").description("Manage email account providers and draft/send flows.");

email.command("providers").option("--format <format>", "table, json, or markdown", "table").description("List email account providers.").action((options) => {
  print(listEmailAccountProviders(), options.format as OutputFormat);
});

email.command("accounts").option("--format <format>", "table, json, or markdown", "table").description("List connected email accounts.").action((options) => {
  print([], options.format as OutputFormat);
});

email
  .command("send")
  .argument("<draft-id>", "Email draft id")
  .option("--dry-run", "Evaluate without sending", false)
  .option("--format <format>", "table, json, or markdown", "table")
  .description("Request or dry-run an outbound email send.")
  .action((draftId, options) => {
    const riskScore = scoreAccountActionRisk({ action: "email:send", externalRecipientCount: 1 });
    const decision = evaluateAccountPolicy({
      action: "email:send",
      dryRun: Boolean(options.dryRun),
      riskScore,
      grant: {
        id: "dry_run_grant",
        accountId: "unknown",
        principal: { type: "user", id: process.env.COMMANDBOARD_DID || "local-user" },
        permissions: ["email:send"],
        policy: [],
        createdAt: new Date(0).toISOString()
      }
    });

    print(
      {
        provider: "unknown",
        draft_id: draftId,
        action: "email:send",
        dry_run: Boolean(options.dryRun),
        scopes_required: ["email:send"],
        policy_decision: decision.decision,
        risk_score: decision.riskScore,
        payload_preview: { draft_id: draftId }
      },
      options.format as OutputFormat
    );
  });

program.command("tui").description("Launch the tmux-friendly TUI.").action(() => {
  console.log(renderTui());
  console.log("\nPlugin status:\n" + renderPluginStatus());
});

program
  .command("update")
  .alias("upgrade")
  .description("Update the local LogicSRC CLI.")
  .option("--check", "Report whether an update is available without installing it")
  .action(async (options) => {
    const manifest = readManifest();
    const ref = trackedRef(manifest);
    const local = { version: localVersion(), commit: manifest?.commit ?? null };

    console.log(`Tracking: ${GH_REPO}@${ref}`);
    const remote = await fetchRemoteState(ref);
    const status = updateStatus(local, remote);

    console.log(`Current version: ${status.currentVersion}${local.commit ? ` (${short(local.commit)})` : ""}`);
    console.log(
      `Latest version: ${status.latestVersion ?? "unknown"}${status.latestCommit ? ` (${short(status.latestCommit)})` : ""}`
    );

    if (status.upToDate) {
      console.log(`LogicSRC CLI is already up to date — ${status.reason}.`);
      return;
    }

    console.log(`Update available — ${status.reason}.`);
    if (options.check) {
      console.log(`Run 'logicsrc update' (or: curl -fsSL ${INSTALL_URL} | sh -s -- update) to install it.`);
      return;
    }

    console.log(`Reinstalling from ${INSTALL_URL}…`);
    const result = spawnSync("sh", ["-c", `curl -fsSL ${INSTALL_URL} | sh -s -- update`], { stdio: "inherit" });
    if (result.status !== 0) {
      console.error(`Update failed (exit ${result.status ?? "signal"}). Re-run by hand: curl -fsSL ${INSTALL_URL} | sh -s -- update`);
      process.exitCode = 1;
      return;
    }
    console.log(`Updated. Install root: ${installHome()} — config preserved at ${logicsrcHome()}`);
  });

program.command("remove").alias("uninstall").option("--purge", "Remove config and auth tokens").description("Remove local LogicSRC CLI.").action((options) => {
  console.log("Removed LogicSRC CLI.");
  console.log(options.purge
    ? `Removed config and auth tokens from ${logicsrcHome()}.`
    : `Preserved config at ${logicsrcHome()}. Run with --purge to remove config and auth tokens.`);
});

function validateFile(kindArg: string, file: string) {
  const kind = assertSchemaKind(kindArg);
  const input = readFileSync(file, "utf8");
  const result = validate(kind, parseDocument(input, file));
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`- ${error.instancePath || "/"} ${error.message}`);
    }
    throw new Error(`Invalid LogicSRC ${kind} schema: ${file}`);
  }
  console.log(`Valid LogicSRC ${kind} schema: ${file}`);
}

function toTaskSchema(item: (typeof tasks)[number]) {
  return {
    type: "logicsrc.task",
    version: "0.1",
    title: item.title,
    description: item.title,
    board: item.board,
    creator_did: "anthony.coinpay",
    status: item.status,
    budget: { amount: Number.parseFloat(item.budget), currency: item.budget.replace(/[0-9. ]/g, "") || "USDC" },
    assignee_did: item.assignee ?? undefined
  };
}

function resolveArcadeGame(options: { arcade?: string | boolean; waitingArcade?: boolean; waitingGame?: string }) {
  if (options.arcade === false || process.env.LOGICSRC_NO_ARCADE === "1") {
    return undefined;
  }

  if (options.waitingGame) {
    return options.waitingGame;
  }

  if (typeof options.arcade === "string") {
    return options.arcade;
  }

  const config = readConfig();
  const configuredDefault = String(getConfigValue("waiting.arcade.defaultGame", config) ?? "hangman");

  if (options.arcade === true || options.waitingArcade || process.env.LOGICSRC_ARCADE === "1") {
    return process.env.LOGICSRC_ARCADE_GAME || configuredDefault;
  }

  return undefined;
}

function splitOption(value: string | undefined) {
  return value
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function runYoloArcade(game: string, repo?: string) {
  const task: TaskSnapshot = {
    id: "agentswarm_yolo",
    title: repo ? `AgentSwarm YOLO on ${repo}` : "AgentSwarm YOLO session",
    status: "running",
    phase: "starting",
    progress: 0.05,
    costUsd: 0,
    lastMessage: "launching Waiting Arcade"
  };

  await runArcadeSession({
    game,
    standalone: false,
    task,
    simulateTask: true,
    logs: ["AgentSwarm master session started.", "Task continues while Waiting Arcade is active."]
  });
}

registerKeysCommands(program);
registerKeyringCommands(program);
registerPasswdCommand(program);

// LOGICSRC_API_KEY: prepare the key's identity (first use registers a machine
// key's own public key) before any command that talks to the credentials app.
const API_KEY_COMMANDS = new Set(["teams", "secrets", "credentials", "whoami", "keys"]);
program.hook("preAction", async (_root, actionCommand) => {
  // Post-quantum pins live on this machine, never taken from the server: once an
  // identity has had an ML-KEM-1024 grant here, nothing weaker is sealed to it.
  setPqPinStore(filePinStore(join(logicsrcHome(), "pq-pins.json")));
  let top: Command = actionCommand;
  while (top.parent && top.parent !== program) top = top.parent;
  if (API_KEY_COMMANDS.has(top.name())) await prepareApiKeyAuth();
  // An identity holding the 2026-12-04 X-Wing (ML-KEM-768) key moves to
  // ML-KEM-1024 before the command runs (never failing it). Person logins only.
  if (PQ_AUTO_COMMANDS.has(top.name()) && !PQ_AUTO_SKIP.has(actionCommand.name()) && !envApiKey() && !envIdentityKey() && !readActiveKeyIdentity()) await autoPqUpgrade();
});
const PQ_AUTO_COMMANDS = new Set(["teams", "secrets", "credentials"]);
const PQ_AUTO_SKIP = new Set(["pq-upgrade", "key", "rotate-identity", "login", "logout"]);

registerOpenContextCommands(program);
registerOpenCredsCommands(program);
registerOntologyCommands(program);
registerPrdCommands(program);
registerFleetCommands(program);
registerErrandCommands(program);
registerOpenMcpCommands(program);
registerMcpCommands(program);
// Every other word under `logicsrc openspec` is OpenSpec.dev's own CLI.
registerOpenSpecDevPassthrough(openspec);

program.addHelpText(
  "after",
  `
Your machines and keys (settings: ~/.config/logicsrc/fleet.json):
  logicsrc rotate-keys     replace your provider keys: does what it can alone, then says what to click and waits
                           for the paste (one key: logicsrc rotate-keys npm)
  logicsrc setpw           one password everywhere: machines, KDE wallets, CoinPay, logicsrc
  logicsrc box-passwords   a new random password on every machine (after a break-in)
  logicsrc ssh-rotate      new SSH keys on every machine
  logicsrc kde-wallet      KDE wallets: status, rekey, reset
  logicsrc boxpw <machine> show a machine's saved password
  logicsrc kids-kit        one passphrase that opens everything, for your family`
);
const builtIn = new Set(program.commands.flatMap((c) => [c.name(), ...c.aliases()]));
const external = findExternalCommand(process.argv.slice(2), builtIn);
if (external) process.exitCode = runExternalCommand(external);
else
  program.parseAsync(process.argv).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });

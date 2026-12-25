import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Commands that ship with the CLI as programs: packages/cli/commands. Searched before PATH. */
export const BUNDLED_COMMANDS = fileURLToPath(new URL("../commands", import.meta.url));

/**
 * `logicsrc <word>` runs `logicsrc-<word>`, from the CLI's own commands directory or else from PATH, when <word> is
 * not a built-in command, the way git does it.
 * Built-in commands and aliases always win, so a program on PATH can never stand in for one.
 */
export function findExternalCommand(
  argv: readonly string[],
  builtIn: ReadonlySet<string>,
  path: string = `${BUNDLED_COMMANDS}${delimiter}${process.env.PATH ?? ""}`
): { file: string; args: string[] } | undefined {
  const [word, ...args] = argv;
  if (!word || !/^[a-z][a-z0-9-]*$/.test(word) || word === "help" || builtIn.has(word)) return undefined;
  for (const dir of path.split(delimiter)) {
    if (!dir.startsWith("/")) continue; // never the current directory
    const file = join(dir, `logicsrc-${word}`);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return { file, args };
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** Run it on this terminal and return its exit code. */
export function runExternalCommand(found: { file: string; args: string[] }): number {
  const r = spawnSync(found.file, found.args, { stdio: "inherit" });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

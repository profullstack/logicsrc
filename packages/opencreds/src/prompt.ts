/**
 * Terminal input for secrets.
 *
 * A master password must not appear in the shell history, the process list, or
 * the terminal scrollback, which rules out an argument, an environment variable
 * and an unmuted read. So: read from the TTY with echo off, and offer stdin for
 * the scripted case.
 */

import { createInterface } from "node:readline";
// Prompts go to stderr so stdout carries only the answer: `eval "$(opencreds
// unlock)"` then captures the export line and nothing else.
import { stdin, stderr } from "node:process";

/** Read a line with the terminal's echo turned off. */
export async function promptSecret(label: string): Promise<string> {
  if (!stdin.isTTY) {
    // Not a terminal: read one line from stdin instead of failing. This is the
    // `echo … | opencreds …` path, and it is why every secret flag accepts `-`.
    return readLineFromStdin();
  }

  const rl = createInterface({ input: stdin, output: stderr, terminal: true });
  const asMutable = rl as unknown as { output: { write: (chunk: string) => void }; _writeToOutput?: (s: string) => void };

  let muted = false;
  asMutable._writeToOutput = function write(chunk: string): void {
    if (!muted) {
      asMutable.output.write(chunk);
      return;
    }
    // Echo nothing at all rather than asterisks: a length is information, and
    // it is the one piece of a password an observer gets for free otherwise.
    if (chunk.includes("\n")) asMutable.output.write("\n");
  };

  const answer = await new Promise<string>((resolve) => {
    rl.question(label, (value) => resolve(value));
    muted = true;
  });
  muted = false;
  rl.close();
  return answer;
}

export interface NewSecretIo {
  ask: (label: string) => Promise<string>;
  say: (line: string) => void;
  /** Someone is there to answer again. A script is not asked twice. */
  interactive: boolean;
}

/**
 * Ask twice until both entries agree. A typo'd master password is an empty
 * vault, but a typo must not end the command either: in `passwd --email` it
 * would throw away a browser confirmation and a spent one-time code.
 */
export async function promptNewSecret(label: string, confirmLabel = "Repeat: ", io: Partial<NewSecretIo> = {}): Promise<string> {
  const ask = io.ask ?? promptSecret;
  const say = io.say ?? ((line: string) => void stderr.write(`${line}\n`));
  const interactive = io.interactive ?? Boolean(stdin.isTTY);
  for (;;) {
    const first = await ask(label);
    let problem = "A password is required";
    if (first.length > 0) {
      if ((await ask(confirmLabel)) === first) return first;
      problem = "The two entries did not match";
    }
    if (!interactive) throw new Error(problem);
    say(`${problem}. Try again (nothing shows while you type; Ctrl-C to stop).`);
  }
}

export async function promptLine(label: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stderr });
  const answer = await new Promise<string>((resolve) => rl.question(label, resolve));
  rl.close();
  return answer;
}

/** A yes/no gate. Anything but an explicit yes is a no. */
export async function confirm(question: string): Promise<boolean> {
  if (!stdin.isTTY) return false;
  const answer = await promptLine(`${question} [y/N] `);
  return /^y(es)?$/i.test(answer.trim());
}

export function readLineFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => {
      data += chunk;
    });
    stdin.on("end", () => resolve(data.replace(/\r?\n$/, "")));
    stdin.on("error", reject);
  });
}

/**
 * Resolve a flag value that may be `-`, meaning "read it from stdin".
 *
 * Every secret-bearing flag goes through here, so a secret need never appear in
 * an argument vector that `ps` will happily print to anyone on the box.
 */
export async function resolveSecretFlag(value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (value === "-") return readLineFromStdin();
  return value;
}

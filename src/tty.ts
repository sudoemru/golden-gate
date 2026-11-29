/**
 * A secret typed or pasted at the keyboard, never echoed.
 *
 * Measured 26.09: `opengate telegram setup` read the bot token with a plain
 * stdin read; the terminal echoed it, and the operator's copied terminal
 * output carried the token into a chat transcript. At a terminal the input is
 * now read in raw mode — nothing is shown, Enter ends it, Ctrl-C cancels —
 * and escape sequences (Ctrl+Enter arrives as ESC[27;5;13~ on some
 * terminals, and did in that run) are dropped rather than becoming part of
 * the secret. Piped input, which no terminal echoes, is read as before.
 */
import type { Readable, Writable } from "node:stream";

type TtyIn = Readable & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };

async function readAll(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of input) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

export async function readSecret(prompt: string, io: { input?: TtyIn; output?: Writable } = {}): Promise<string> {
  const input = io.input ?? (process.stdin as TtyIn);
  const output = io.output ?? process.stderr;
  // Piped: exactly as before — only the one trailing newline a shell adds is dropped.
  if (!input.isTTY || !input.setRawMode) return (await readAll(input)).replace(/\r?\n$/, "");
  output.write(prompt);
  input.setRawMode(true);
  input.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    let esc = false;
    const finish = (err?: Error) => {
      input.removeListener("data", onData);
      input.setRawMode!(false);
      input.pause();
      output.write("\n");
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of typeof chunk === "string" ? chunk : chunk.toString("utf8")) {
        if (esc) { if (/[A-Za-z~]/.test(ch)) esc = false; continue; }
        if (ch === "\u001b") { esc = true; continue; }
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return finish();
        if (ch === "\u0003") return finish(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") { value = value.slice(0, -1); continue; }
        if (ch >= " ") value += ch;
      }
    };
    input.on("data", onData);
  });
}

/**
 * Use a secret without seeing it: `opengate secret exec` and `secret fill`.
 *
 * `exec` runs a command (no shell) with vault values injected as environment
 * variables; `fill --to-stdin-of` pipes a stored password into a command's
 * stdin. Whatever the command prints passes through a streaming redactor that
 * masks every injected value and its common encodings (JSON-escaped, URL,
 * hex, base64 at all three alignments, base64url), so a command that echoes
 * its environment does not put the value in the agent's transcript.
 *
 * HONEST LIMIT: masking known encodings is best effort. A command the agent
 * writes can transform the value (reverse it, split it, XOR it) and print
 * that; no redactor can stop an agent that is free to compute. That is why the
 * gate treats `secret exec` / `secret fill --to-stdin-of` as an ASK for an
 * agent (policy.ts) — the operator sees the exact command before the value is
 * ever injected.
 */
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { validSecretName, vaultGet, type VaultDeps } from "./vault.ts";
import { note, readMeta, reservedSecretName, type Deps } from "./secret-request.ts";

export class ExecError extends Error {}

const BLOCKED_VARS = /^(?:PATH|LD_.*|DYLD_.*|NODE_OPTIONS|BASH_ENV|ENV|SHELLOPTS|PS4|IFS|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|OPENGATE_.*|KAPI_.*)$/i;
const MIN_ENCODED = 6;
const CHILD_ALLOW = new Set(["OPENGATE_HOME"]);
/** What the child does not inherit: every variable whose name starts with OPENGATE or KAPI (the gate's own credentials, webhooks, DSNs, chat ids, whatever the next integration is called) except the explicit allow-list. OPENGATE_HOME is the only one a child legitimately needs (it finds the same vault and ledger); the harness markers (OPENGATE_AGENT, _HARNESS, _GATED, …) are the gate's own, not the command's. */
const CHILD_SCRUB = /^(?:OPENGATE|KAPI)/i;
const WRAP_WIDTHS = [76, 64];
/** Longest wrapped line plus its CRLF, plus one: how far past a line break a cut may still land inside the same line. */
const HOLD_WINDOW = Math.max(...WRAP_WIDTHS) + 5;
/** Without any newline in the buffer, hold at most this many characters (bounds memory for a child that prints none). */
const HOLD_LINE_CAP = 8192;

export function childEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!CHILD_SCRUB.test(k) || CHILD_ALLOW.has(k.toUpperCase())) env[k] = v;
  return env;
}

function b64Variants(value: string): string[] {
  const buf = Buffer.from(value, "utf8");
  const out: string[] = [];
  for (const k of [0, 1, 2]) {
    const enc = Buffer.concat([Buffer.alloc(k, 0x41), buf]).toString("base64").replace(/=+$/, "");
    const skip = [0, 2, 3][k]!;
    // The last character carries bits of whatever follows the value unless the byte count is a multiple of three.
    const trim = (k + buf.length) % 3 === 0 ? 0 : 1;
    const part = enc.slice(skip, enc.length - trim);
    if (part.length >= MIN_ENCODED) out.push(part, part.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return out;
}

/** The value and the encodings a careless command is likely to print it in, longest first. */
export function variantsOf(value: string): string[] {
  const set = new Set<string>([value]);
  const more = [
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value),
    encodeURIComponent(value).replace(/%20/g, "+"),
    Buffer.from(value, "utf8").toString("hex"),
    Buffer.from(value, "utf8").toString("hex").toUpperCase(),
    ...b64Variants(value),
  ];
  for (const v of more) if (v.length >= MIN_ENCODED || v === value) set.add(v);
  return [...set].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** Streaming masker. Holds back the longest possible partial match so a value split across chunks is still caught. */
export class Redactor {
  private readonly rules: Array<{ needle: string; mask: string }>;
  private readonly wrapRules: Array<{ needle: string; mask: string }>;
  private readonly hold: number;
  private buf = "";
  private readonly dec = new StringDecoder("utf8");
  constructor(entries: Array<{ name: string; value: string }>) {
    this.rules = entries.flatMap((e) => variantsOf(e.value).map((needle) => ({ needle, mask: `[vault:${e.name}]` })))
      .sort((a, b) => b.needle.length - a.needle.length);
    this.wrapRules = entries.flatMap((e) => b64Variants(e.value).map((needle) => ({ needle, mask: `[vault:${e.name}]` })));
    // A wrapped copy is longer by one line break (up to two characters) per line.
    const wrapped = Math.max(0, ...this.wrapRules.map((r) => r.needle.length + 2 * Math.ceil(r.needle.length / Math.min(...WRAP_WIDTHS)) + 2));
    this.hold = Math.max(0, wrapped, ...this.rules.map((r) => r.needle.length - 1));
  }
  /** base64 printed in fixed-width lines (coreutils `base64` wraps at 76, PEM at 64, LF or CRLF): unwrap each block of such lines and judge it as one run. */
  private maskWrapped(text: string): string {
    if (!this.wrapRules.length || !text.includes("\n")) return text;
    let t = text;
    for (const w of WRAP_WIDTHS) t = this.maskWidth(t, w);
    return t;
  }
  /**
   * One width: the blocks `(?:[A-Za-z0-9+/]{w}\r?\n)+[A-Za-z0-9+/]{0,w}={0,2}`, found by walking line ends instead of by a
   * regex repeat (a `+` group over megabytes overflowed the regex stack, and `{w}` retried from every start of a
   * near-miss line was quadratic in w). Each character is looked at a bounded number of times.
   */
  private maskWidth(text: string, w: number): string {
    const b64 = (i: number): boolean => {
      const c = text.charCodeAt(i);
      return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
    };
    // index just after the line break of a full line that starts exactly at `at`, or -1
    const fullAt = (at: number): number => {
      let j = at + w;
      if (j >= text.length) return -1;
      for (let i = at; i < j; i++) if (!b64(i)) return -1;
      if (text[j] === "\r") j++;
      return text[j] === "\n" ? j + 1 : -1;
    };
    let out = "";
    let copied = 0;
    let scan = 0;
    for (;;) {
      const nl = text.indexOf("\n", scan);
      if (nl < 0) break;
      // leftmost start of w base64 characters in front of this line break (a longer run starts w characters back)
      const eol = nl > scan && text[nl - 1] === "\r" ? nl - 1 : nl;
      let n = 0;
      while (n < w && eol - n - 1 >= scan && b64(eol - n - 1)) n++;
      if (n < w) { scan = nl + 1; continue; }
      const start = eol - w;
      let end = nl + 1;
      for (let nx = fullAt(end); nx >= 0; nx = fullAt(end)) end = nx;
      let k = 0;
      while (k < w && end + k < text.length && b64(end + k)) k++;
      end += k;
      for (let e = 0; e < 2 && text[end] === "="; e++) end++;
      const m = text.slice(start, end);
      const flat = m.replace(/\r?\n/g, "");
      const hit = this.wrapRules.find((r) => flat.includes(r.needle));
      if (hit) {
        out += text.slice(copied, start) + hit.mask + (/\n$/.test(m) ? (m.endsWith("\r\n") ? "\r\n" : "\n") : "");
        copied = end;
      }
      scan = end;
    }
    return copied === 0 && out === "" ? text : out + text.slice(copied);
  }
  private mask(text: string): string {
    let t = this.maskWrapped(text);
    for (const r of this.rules) if (t.includes(r.needle)) t = t.split(r.needle).join(r.mask);
    return t;
  }
  push(chunk: Buffer | string): string {
    this.buf += typeof chunk === "string" ? chunk : this.dec.write(chunk);
    this.buf = this.mask(this.buf);
    let cut = Math.max(0, this.buf.length - this.hold);
    // Never cut inside a wrapped line: a held tail that starts mid-line hides the head of the block from the next
    // pass (the block regex needs whole lines). Hold back to the previous line end instead. A child that never
    // prints a newline cannot grow this: past HOLD_LINE_CAP characters the plain cut applies again.
    const nl = cut > 0 ? this.buf.lastIndexOf("\n", cut - 1) : -1;
    // Only a tail that could be the start of a wrapped line (base64 characters, at most a CR) is held to the line start;
    // anything else (text already masked, prose) cuts as before, so a masked value is not scanned a second time.
    if (this.wrapRules.length && (cut - nl <= HOLD_WINDOW || (nl < 0 && this.buf.length <= HOLD_LINE_CAP)) && /^[A-Za-z0-9+/]*\r?$/.test(this.buf.slice(nl + 1, cut))) cut = nl + 1;
    const out = this.buf.slice(0, cut);
    this.buf = this.buf.slice(cut);
    return out;
  }
  flush(): string {
    this.buf += this.dec.end();
    const out = this.mask(this.buf);
    this.buf = "";
    return out;
  }
  /** One-shot form for tests and small outputs. */
  static once(entries: Array<{ name: string; value: string }>, text: string): string {
    const r = new Redactor(entries);
    return r.push(text) + r.flush();
  }
}

export type EnvSpec = { varName: string; vaultName: string };

/** `VAR=vault:NAME` → parts. Only vault references: an env var that is already in the environment needs no helper. */
export function parseEnvSpec(spec: string): EnvSpec {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=vault:(.+)$/.exec(spec);
  if (!m) throw new ExecError(`--env takes VAR=vault:<name> (got a different shape)`);
  if (BLOCKED_VARS.test(m[1]!)) throw new ExecError(`--env ${m[1]}: this variable changes how programs load or the gate's own behaviour; it cannot carry a secret`);
  if (!validSecretName(m[2]!)) throw new ExecError(`--env ${m[1]}: invalid secret name`);
  if (reservedSecretName(m[2]!)) throw new ExecError(`--env ${m[1]}: names starting with opengate/kapi hold the gate's own credentials; they cannot be injected into a command`);
  return { varName: m[1]!, vaultName: m[2]! };
}

export type RunIO = {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env?: NodeJS.ProcessEnv;
  vault?: VaultDeps;
  receipts?: Deps;
};

function run(cmd: string[], env: NodeJS.ProcessEnv, stdin: string | undefined, redactors: { out: Redactor; err: Redactor }, io: RunIO): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { env, stdio: [stdin === undefined ? "inherit" : "pipe", "pipe", "pipe"], shell: false });
    child.stdout!.on("data", (c: Buffer) => { const o = redactors.out.push(c); if (o) io.stdout(o); });
    child.stderr!.on("data", (c: Buffer) => { const o = redactors.err.push(c); if (o) io.stderr(o); });
    if (stdin !== undefined) { child.stdin!.on("error", () => {}); child.stdin!.end(stdin); }
    child.on("error", (e) => { io.stderr(`opengate: could not start ${basename(cmd[0]!)}: ${(e as NodeJS.ErrnoException).code ?? "error"}\n`); resolve(127); });
    child.on("close", (code, signal) => {
      const a = redactors.out.flush(); if (a) io.stdout(a);
      const b = redactors.err.flush(); if (b) io.stderr(b);
      resolve(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1));
    });
  });
}

/** Run `cmd` with secrets injected per `specs`. Returns the command's exit code. Nothing is run unless every secret resolves. */
export async function secretExec(specs: string[], cmd: string[], io: RunIO): Promise<number> {
  if (!specs.length) throw new ExecError("give at least one --env VAR=vault:<name>");
  if (!cmd.length) throw new ExecError("give the command after `--`");
  const parsed = specs.map(parseEnvSpec);
  const env: NodeJS.ProcessEnv = childEnv(io.env ?? process.env);
  const entries: Array<{ name: string; value: string }> = [];
  for (const p of parsed) {
    const v = vaultGet(p.vaultName, io.vault ?? {});
    if (v === undefined) throw new ExecError(`no secret named "${p.vaultName}" (or no keychain) — nothing was run`);
    env[p.varName] = v;
    entries.push({ name: p.vaultName, value: v });
  }
  const code = await run(cmd, env, undefined, { out: new Redactor(entries), err: new Redactor(entries) }, io);
  usedReceipt(io, "exec", parsed.map((p) => p.vaultName), cmd, code);
  return code;
}

/** The login's non-secret half: what a browser agent needs to find the form. Never the password. */
export function loginInfo(name: string, d: Deps & { vault?: VaultDeps } = {}): { name: string; username?: string; origin?: string; label?: string } {
  if (!validSecretName(name)) throw new ExecError("invalid secret name");
  if (vaultGet(name, d.vault ?? {}) === undefined) throw new ExecError(`no secret named "${name}" (or no keychain)`);
  const m = readMeta(d)[name];
  return { name, ...(m?.username ? { username: m.username } : {}), ...(m?.origin ? { origin: m.origin } : {}), ...(m?.label ? { label: m.label } : {}) };
}

/** Pipe the stored password (plus a newline) into `cmd`'s stdin. Output is redacted; the agent gets only the command's own result. */
export async function fillToStdin(name: string, cmd: string[], io: RunIO): Promise<number> {
  if (!cmd.length) throw new ExecError("give the command after `--to-stdin-of`");
  if (!validSecretName(name)) throw new ExecError("invalid secret name");
  if (reservedSecretName(name)) throw new ExecError("names starting with opengate/kapi hold the gate's own credentials; they cannot be piped into a command");
  const v = vaultGet(name, io.vault ?? {});
  if (v === undefined) throw new ExecError(`no secret named "${name}" (or no keychain) — nothing was run`);
  const entries = [{ name, value: v }];
  const code = await run(cmd, childEnv(io.env ?? process.env), `${v}\n`, { out: new Redactor(entries), err: new Redactor(entries) }, io);
  usedReceipt(io, "fill-stdin", [name], cmd, code);
  return code;
}

/** Receipt for a use: secret NAMES, the program's basename and its exit code. No argv (it may carry arguments), no value. */
function usedReceipt(io: RunIO, how: string, names: string[], cmd: string[], code: number): void {
  note(io.receipts ?? {}, "SecretUsed", { how, names, program: basename(cmd[0]!), exit: code });
}

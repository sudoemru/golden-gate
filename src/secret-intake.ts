/**
 * Secret intake — the owner hands a secret to the machine from the phone (Telegram), with explicit approval, without
 * the value ever passing through an AI agent's chat, context or logs.
 *
 *   /secret NAME   → the bot asks for approval (Approve/Deny button, or the owner's TOTP code when one is set up)
 *   <value>        → the NEXT message; the bot deletes it from the chat at once, writes it to the env file, replies
 *                    with the name and the last 4 characters only, and deletes its own prompt.
 *
 * Rules (owner design, 10.11):
 *   - OFF by default. `secretIntake.enabled` is read from the HOME policy only (a project policy cannot turn it on),
 *     so enabling is an owner policy change — which the gate already treats as governance.
 *   - Owner chat only (the caller checks the chat id before anything here runs).
 *   - NAME must match `secretIntake.namePattern` (default `^(CLIPPER|KK|GB)_[A-Z0-9_]{2,60}$`) and never a gate or
 *     self-protection name (`OPENGATE_*`, `KAPI_*`, `PATH`, `LD_*` …), whatever the pattern says.
 *   - Atomic write (tmp file 0600 in the same directory, fsync, rename), other lines untouched, backup
 *     `<file>.bak-<ts>` 0600, an existing NAME replaced only after a second (button) confirmation.
 *   - The ledger gets name, action, sha256 prefix (8), length and time — never the value. While an intake is open,
 *     every message goes here and never to `answer()` (whose recall receipt would log the text).
 *   - The agent-facing gate rules are untouched: agents still cannot read or write the env file.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Ledger } from "./ledger.ts";
import { approvalSecret, commandHash, signCallback } from "./approval-sign.ts";
import { findLive } from "./approval-state.ts";
import { totpCheck, totpConfigured } from "./totp.ts";

export const DEFAULT_NAME_PATTERN = "^(CLIPPER|KK|GB)_[A-Z0-9_]{2,60}$";
export const DEFAULT_ENV_FILE = "~/.hermes/.env";
export const INTAKE_TTL_MS = 5 * 60_000;
export const MAX_VALUE_CHARS = 4096;
export const RATE_MAX = 5;
export const RATE_WINDOW_MS = 60 * 60_000;

export type SecretIntakeConfig = { enabled?: boolean; envFile?: string; namePattern?: string };

/** Names no pattern may ever admit: the gate's own, and variables that change how programs load code. */
const FORBIDDEN_NAME = /^(?:OPENGATE_|KAPI_|LD_|DYLD_|BASH_FUNC_)|^(?:PATH|HOME|SHELL|IFS|ENV|BASH_ENV|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|GIT_SSH_COMMAND|GIT_ASKPASS)$/;

/** The policy value, normalised. Anything malformed means "off"/"default": a typo can never switch the feature on. */
export function sanitizeSecretIntake(raw: unknown): SecretIntakeConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: SecretIntakeConfig = {};
  if (o.enabled === true) out.enabled = true;
  if (typeof o.envFile === "string" && o.envFile.trim() && o.envFile.length <= 400 && !o.envFile.includes("\0")) out.envFile = o.envFile.trim();
  if (typeof o.namePattern === "string" && o.namePattern.length <= 200) {
    try { new RegExp(o.namePattern); out.namePattern = o.namePattern; } catch { /* keep the default */ }
  }
  return Object.keys(out).length ? out : undefined;
}

export function nameAllowed(name: string, cfg: SecretIntakeConfig): boolean {
  if (!/^[A-Z][A-Z0-9_]{1,79}$/.test(name) || FORBIDDEN_NAME.test(name)) return false;
  let re: RegExp;
  try { re = new RegExp(cfg.namePattern ?? DEFAULT_NAME_PATTERN); } catch { re = new RegExp(DEFAULT_NAME_PATTERN); }
  return re.test(name);
}

export function resolveEnvFile(cfg: SecretIntakeConfig, home = homedir()): string {
  const f = cfg.envFile ?? DEFAULT_ENV_FILE;
  return f === "~" ? home : f.startsWith("~/") ? join(home, f.slice(2)) : f;
}

const sha8 = (v: string): string => createHash("sha256").update(v).digest("hex").slice(0, 8);
/** What the bot may show of a value. A short value would be half revealed by 4 characters, so it shows none. */
const tail = (v: string): string => (v.length >= 12 ? `…${v.slice(-4)}` : "(kısa değer / short value)");

function envLine(name: string, value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]*$/.test(value)) return `${name}=${value}`;
  if (!value.includes("'")) return `${name}='${value}'`;
  return `${name}="${value.replace(/[\\"$`]/g, "\\$&")}"`;
}

const lineIsName = (line: string, name: string): boolean => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(line);

export function envHasName(file: string, name: string): boolean {
  try { return readFileSync(file, "utf8").split("\n").some((l) => lineIsName(l, name)); } catch { return false; }
}

/** Replace or append one line. Atomic, 0600, other lines untouched, backup of the previous file (0600). */
export function writeEnvValue(file: string, name: string, value: string, now = Date.now()): { replaced: boolean; backup?: string } {
  let target = file;
  try { target = realpathSync(file); } catch { /* not there yet */ }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  let text = "";
  let had = false;
  try { text = readFileSync(target, "utf8"); had = true; } catch { /* new file */ }
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const line = envLine(name, value);
  const at = lines.findIndex((l) => lineIsName(l, name));
  if (at >= 0) lines[at] = line; else lines.push(line);
  let backup: string | undefined;
  if (had) {
    backup = `${target}.bak-${new Date(now).toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
    copyFileSync(target, backup);
    chmodSync(backup, 0o600);
  }
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeSync(fd, `${lines.join("\n")}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  try { chmodSync(tmp, 0o600); renameSync(tmp, target); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
  chmodSync(target, 0o600);
  return { replaced: at >= 0, ...(backup ? { backup } : {}) };
}

type Stage = "approval" | "confirm" | "value";
type State = { name: string; stage: Stage; expires: number; nonce?: string; prompts: number[]; replace: boolean };
type Saved = { pending?: State; attempts: number[] };

const stateFile = (home: string) => join(home, "secret-intake.json");
function load(home: string): Saved {
  try {
    const j = JSON.parse(readFileSync(stateFile(home), "utf8")) as Saved;
    return { ...(j.pending ? { pending: j.pending } : {}), attempts: Array.isArray(j.attempts) ? j.attempts.filter((n) => typeof n === "number") : [] };
  } catch { return { attempts: [] }; }
}
function save(home: string, s: Saved): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(stateFile(home), JSON.stringify(s), { mode: 0o600 });
  try { chmodSync(stateFile(home), 0o600); } catch { /* best effort */ }
}

export type IntakeApi = <T>(method: string, body: Record<string, unknown>) => Promise<T>;
export type IntakeDeps = { ledger: Ledger; api: IntakeApi; chat: string; home: string; now?: () => number; config?: () => SecretIntakeConfig | undefined; envHome?: string };
type Msg = { text: string; message_id?: number };

const tr = (en: string, trText: string): string => `${trText}\n${en}`;

function record(deps: IntakeDeps, name: string, action: string, value?: string): void {
  // name, action, sha256 prefix, length, time. Never the value.
  deps.ledger.append({
    agent: "opengate", sessionId: "telegram-secret", eventType: "SecretIntake",
    payload: { name, action, ...(value !== undefined ? { sha256_8: sha8(value), length: value.length } : {}), at: new Date(deps.now?.() ?? Date.now()).toISOString() },
  });
}

async function say(deps: IntakeDeps, text: string, extra: Record<string, unknown> = {}): Promise<number | undefined> {
  const r = await deps.api<{ message_id?: number } | undefined>("sendMessage", { chat_id: deps.chat, text, ...extra }).catch(() => undefined);
  return typeof r?.message_id === "number" ? r.message_id : undefined;
}
const del = (deps: IntakeDeps, id: number | undefined): Promise<boolean> =>
  id === undefined ? Promise.resolve(false) : deps.api("deleteMessage", { chat_id: deps.chat, message_id: id }).then(() => true, () => false);

/** One Approve/Deny request in the ledger, answered through the existing signed-callback path. */
async function askButtons(deps: IntakeDeps, st: State, now: number, what: string): Promise<void> {
  const nonce = randomBytes(12).toString("hex");
  const summary = `Store secret ${st.name} (${what})`;
  const expiresAt = now + INTAKE_TTL_MS;
  const cmdHash = commandHash("SecretIntake", summary);
  deps.ledger.append({ agent: "opengate", sessionId: "telegram-secret", eventType: "ApprovalRequested", toolName: "SecretIntake", payload: { nonce, via: "secret-intake", toolName: "SecretIntake", summary, reason: "Owner-initiated secret intake", expiresAt, cmdHash } });
  const sec = approvalSecret(deps.home);
  const b = { nonce, cmdHash, expiresAt };
  const id = await say(deps, what === "replace"
    ? tr(`${st.name} already exists in the env file. Replace it?`, `${st.name} env dosyasında zaten var. Değiştirilsin mi?`)
    : tr(`Store ${st.name}? Approve, or send your authenticator code.`, `${st.name} kaydedilsin mi? Onayla, ya da doğrulayıcı kodunu gönder.`), {
    reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: signCallback(sec, b, "approve") }, { text: "Deny", callback_data: signCallback(sec, b, "deny") }]] },
  });
  st.nonce = nonce;
  st.expires = expiresAt;
  if (id !== undefined) st.prompts.push(id);
}

async function askValue(deps: IntakeDeps, st: State, now: number, s: Saved): Promise<void> {
  st.stage = "value";
  st.nonce = undefined;
  st.expires = now + INTAKE_TTL_MS;
  const id = await say(deps, tr(`Send the value of ${st.name} as your next message (5 min). I delete it from this chat straight away. /secret cancel aborts.`, `${st.name} değerini bir sonraki mesaj olarak gönder (5 dk). Hemen bu sohbetten silerim. /secret cancel iptal eder.`));
  if (id !== undefined) st.prompts.push(id);
  s.pending = st;
  save(deps.home, s);
}

async function finish(deps: IntakeDeps, s: Saved, reply?: string): Promise<void> {
  for (const id of s.pending?.prompts ?? []) await del(deps, id);
  delete s.pending;
  save(deps.home, s);
  if (reply) await say(deps, reply);
}

/** `/secret NAME` or `/secret cancel`. */
async function start(msg: Msg, deps: IntakeDeps): Promise<void> {
  const now = deps.now?.() ?? Date.now();
  const cfg = deps.config?.() ?? {};
  const arg = msg.text.replace(/^\/secret(?:@\S+)?/i, "").trim();
  const s = load(deps.home);
  if (arg.toLowerCase() === "cancel") {
    if (s.pending) { record(deps, s.pending.name, "cancelled"); await finish(deps, s, tr("Cancelled.", "İptal edildi.")); } else await say(deps, tr("Nothing to cancel.", "İptal edilecek bir şey yok."));
    return;
  }
  if (!cfg.enabled) { await say(deps, tr("Secret intake is off (secretIntake.enabled in the owner policy).", "Sır alımı kapalı (sahip politikasında secretIntake.enabled).")); return; }
  const name = arg.split(/\s+/)[0] ?? "";
  if (arg.split(/\s+/).length > 1 || !nameAllowed(name, cfg)) {
    record(deps, name.slice(0, 80).replace(/[^\w]/g, "?"), "refused-name");
    await say(deps, tr("That name is not allowed.", "Bu isim izinli değil."));
    return;
  }
  s.attempts = s.attempts.filter((t) => now - t < RATE_WINDOW_MS);
  if (s.attempts.length >= RATE_MAX) {
    record(deps, name, "refused-rate");
    save(deps.home, s);
    await say(deps, tr("Too many attempts this hour.", "Bu saat için çok fazla deneme."));
    return;
  }
  s.attempts.push(now);
  if (s.pending) for (const id of s.pending.prompts) await del(deps, id);
  const exists = envHasName(resolveEnvFile(cfg, deps.envHome), name);
  const st: State = { name, stage: "approval", expires: now + INTAKE_TTL_MS, prompts: [], replace: exists };
  record(deps, name, "requested");
  await askButtons(deps, st, now, "new");
  s.pending = st;
  save(deps.home, s);
}

/** A button decision for a secret-intake request (called after the callback handler recorded it). */
export async function onIntakeDecision(deps: IntakeDeps, nonce: string, decision: "approve" | "deny"): Promise<void> {
  const now = deps.now?.() ?? Date.now();
  const s = load(deps.home);
  const st = s.pending;
  if (!st || st.nonce !== nonce) return;
  if (decision === "deny") { record(deps, st.name, "denied"); await finish(deps, s, tr("Denied.", "Reddedildi.")); return; }
  if (st.stage === "approval" && st.replace) {
    // A second confirmation, buttons only (a TOTP code is single-use and was not asked for here).
    st.stage = "confirm";
    record(deps, st.name, "approved-first");
    await askButtons(deps, st, now, "replace");
    s.pending = st;
    save(deps.home, s);
    return;
  }
  record(deps, st.name, "approved");
  await askValue(deps, st, now, s);
}

/** Is `nonce` an intake request? (so the callback path knows to call onIntakeDecision) */
export const isIntakeNonce = (ledger: Ledger, nonce: string, now: number): boolean => findLive(ledger, nonce, now)?.via === "secret-intake";

/**
 * Called for every message from the owner chat. Returns true when the message was consumed here (so it never reaches
 * `answer()` and its recall receipt).
 */
export async function handleSecretMessage(msg: Msg, deps: IntakeDeps): Promise<boolean> {
  const now = deps.now?.() ?? Date.now();
  if (/^\/secret(?:@\S+)?(?:\s|$)/i.test(msg.text)) { await start(msg, deps); return true; }
  const s = load(deps.home);
  const st = s.pending;
  if (!st) return false;
  const cfg = deps.config?.() ?? {};
  // Whatever happens next, a message sent while an intake is open may hold the secret: it leaves the chat first.
  const gone = () => del(deps, msg.message_id);
  if (!cfg.enabled) { await gone(); record(deps, st.name, "refused-disabled"); await finish(deps, s, tr("Secret intake is off.", "Sır alımı kapalı.")); return true; }
  if (st.expires <= now) {
    await gone();
    record(deps, st.name, "expired");
    await finish(deps, s, tr("Expired — nothing was stored. Start again with /secret NAME.", "Süre doldu — hiçbir şey kaydedilmedi. /secret NAME ile yeniden başla."));
    return true;
  }
  if (st.stage !== "value") {
    // Waiting for approval. A TOTP code approves; anything else (maybe the value, sent early) is deleted and not kept.
    const code = msg.text.trim();
    await gone();
    if (st.stage === "approval" && totpConfigured(deps.home) && /^\d{6}$/.test(code)) {
      if (totpCheck(code, deps.home, now)) {
        if (st.nonce) deps.ledger.append({ agent: "opengate", sessionId: "telegram-secret-approval", eventType: "ApprovalDecision", payload: { nonce: st.nonce, decision: "approve", via: "totp" } });
        await onIntakeDecision(deps, st.nonce ?? "", "approve");
      } else {
        record(deps, st.name, "refused-totp");
        await say(deps, tr("That code is not valid.", "Kod geçerli değil."));
      }
      return true;
    }
    record(deps, st.name, "refused-early");
    await say(deps, tr("Not approved yet — tap Approve (or send your code). That message was deleted and not stored.", "Henüz onaylanmadı — Onayla'ya bas (ya da kodunu gönder). O mesaj silindi, kaydedilmedi."));
    return true;
  }
  const value = msg.text;
  const deleted = await gone();
  if (value.length === 0 || /[\r\n\0]/.test(value) || value.length > MAX_VALUE_CHARS) {
    record(deps, st.name, "refused-value", value.length > MAX_VALUE_CHARS ? undefined : value);
    await finish(deps, s, tr("Refused: the value must be one line of at most 4096 characters. Nothing was stored.", "Reddedildi: değer en çok 4096 karakterlik tek satır olmalı. Hiçbir şey kaydedilmedi."));
    return true;
  }
  try {
    const out = writeEnvValue(resolveEnvFile(cfg, deps.envHome), st.name, value, now);
    record(deps, st.name, out.replaced ? "replaced" : "stored", value);
    await finish(deps, s, tr(`${st.name} ${out.replaced ? "replaced" : "stored"} (${tail(value)}, ${value.length} chars).${deleted ? "" : " WARNING: I could not delete your message — delete it yourself."}`, `${st.name} ${out.replaced ? "değiştirildi" : "kaydedildi"} (${tail(value)}, ${value.length} karakter).${deleted ? "" : " UYARI: mesajını silemedim — kendin sil."}`));
  } catch {
    record(deps, st.name, "write-failed");
    await finish(deps, s, tr("Could not write the env file. Nothing was stored.", "Env dosyası yazılamadı. Hiçbir şey kaydedilmedi."));
  }
  return true;
}

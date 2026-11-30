/**
 * An agent waiting on `recall` / `search` must not wait on a COLD embedder.
 *
 * Ollama loads bge-m3 on the first request after it unloaded the model; on a
 * small machine that takes far longer than a person (or a hook) will wait. So
 * the embedder an interactive read uses is wrapped here:
 *
 *  - ONE absolute deadline (RECALL_DEADLINE_MS, from when the read starts) shared by every embedding call
 *    that read makes — the query and the on-demand document batches together, not one timeout after another
 *    (measured before: 2 x 1.5 s = ~3.0 s of waiting on a cold server);
 *  - past it, the call rejects at once and the read answers with words, saying how long it waited;
 *  - the first time that happens the model is warmed in the background (a detached process, so the
 *    CLI can exit), so the NEXT read finds it loaded. Throttled; never throws; Ollama only.
 *
 * Nothing here changes what a warm embedder returns.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EmbedConfig, type Embedder, type EmbedKind } from "./embed.ts";
import { embedderFor } from "./embed-local.ts";
import { opengateHome } from "./ledger.ts";

/** How long an interactive read waits for meaning before answering with words. */
export const RECALL_DEADLINE_MS = 2000;
/** One warm-up per this long: a burst of cold reads must not start a pile of processes. */
export const WARM_THROTTLE_MS = 90_000;
/** The warm-up request may take as long as a model load takes. */
export const WARM_TIMEOUT_MS = 180_000;

/** The detached warm-up: one POST to /api/embed, then exit. Arguments: host, model. Never prints. */
const WARM_SCRIPT = `
const [host, model] = process.argv.slice(1);
const u = new URL(host.replace(/\\/$/, "") + "/api/embed");
const mod = u.protocol === "https:" ? require("node:https") : require("node:http");
const body = JSON.stringify({ model, input: ["warm"] });
const done = () => process.exit(0);
const req = mod.request(u, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", done); res.on("error", done); });
req.on("error", done);
setTimeout(done, ${WARM_TIMEOUT_MS}).unref();
req.end(body);
`;

export type WarmDeps = {
  home?: string;
  now?: () => number;
  /** Test seam: starts the warm-up; production spawns a detached node. */
  start?: (host: string, model: string) => void;
};

/** "started" | "throttled" | "skipped" (not Ollama, or failure). Never throws. */
export function warmEmbedder(cfg: EmbedConfig, env: NodeJS.ProcessEnv = process.env, deps: WarmDeps = {}): "started" | "throttled" | "skipped" {
  try {
    if (cfg.provider !== "ollama") return "skipped"; // the local model lives in this process and cannot be warmed from outside it
    const home = deps.home ?? opengateHome();
    const now = (deps.now ?? Date.now)();
    const marker = join(home, "embed-warm.json");
    try {
      const last = (JSON.parse(readFileSync(marker, "utf8")) as { at?: unknown }).at;
      if (typeof last === "number" && now - last >= 0 && now - last < WARM_THROTTLE_MS) return "throttled";
    } catch { /* no marker yet */ }
    try { mkdirSync(home, { recursive: true }); writeFileSync(marker, JSON.stringify({ at: now, model: cfg.model }), { mode: 0o600 }); } catch { /* not writable: still warm once */ }
    const host = (cfg.host ?? env.OPENGATE_OLLAMA_HOST ?? "http://127.0.0.1:11434");
    (deps.start ?? startDetached)(host, cfg.model);
    return "started";
  } catch {
    return "skipped";
  }
}

function startDetached(host: string, model: string): void {
  const child = spawn(process.execPath, ["-e", WARM_SCRIPT, host, model], { detached: true, stdio: "ignore", env: { ...process.env, OPENGATE_NO_UPDATE_CHECK: "1" } });
  child.on("error", () => {});
  child.unref();
}

/**
 * `inner` with one shared deadline. After it passes (or when it passes mid-call) every call rejects
 * with "embed: deadline"; `onSlow` runs once, the first time the deadline cuts a call short.
 */
export function withDeadline(inner: Embedder, ms: number, onSlow?: () => void, now: () => number = () => performance.now()): Embedder {
  const start = now();
  let cut = false;
  const guard = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => {}); // the abandoned call may fail later; that is not an unhandled rejection
    const left = ms - (now() - start);
    const expire = (): Error => {
      if (!cut) { cut = true; try { onSlow?.(); } catch { /* fail open */ } }
      return new Error("embed: deadline");
    };
    if (left <= 0) return Promise.reject(expire());
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(expire()), left);
      // Deliberately NOT unref'd: this timer is what settles the caller's await, so it must keep the loop alive until it fires
      // or the call settles (it is cleared then). Unref'd, a caller whose inner embedder holds no handle would see the process
      // exit with the promise pending (node 22: "event loop has already resolved").
      // The embedder's own timeout (a cold model, not a refused connection) counts as "slow" too — it may fire first.
      work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); if (/timeout/i.test(String((e as Error)?.message ?? e))) expire(); reject(e); });
    });
  };
  const out: Embedder = {
    model: inner.model,
    embed: (texts: string[], kind: EmbedKind) => guard(inner.embed(texts, kind)),
  };
  if (inner.dispatch) {
    out.dispatch = (texts: string[], kind: EmbedKind) => {
      const d = inner.dispatch!(texts, kind);
      return { sent: d.sent, done: guard(d.done) };
    };
  }
  return out;
}

/** What an interactive read (recall, search) needs from the config: the embedder, how long to wait, what to do when cut off. */
export type Deadline = { deadlineMs: number; onSlow: () => void };

/**
 * The embedder an interactive read should use, plus its deadline. The deadline is applied PER READ by
 * the reader (`withDeadline` in recallPoolMaybeHybrid / searchHybrid) — an MCP server keeps one embedder
 * for hours, so the clock cannot live in it. Ollama's own per-call timeout is capped to the deadline,
 * (plus a margin, so the reader's clock normally wins) so an abandoned request does not hold the CLI process open long past it.
 */
export function interactiveEmbedder(cfg: EmbedConfig, env: NodeJS.ProcessEnv = process.env, ms = RECALL_DEADLINE_MS): { embedder: Embedder } & Partial<Deadline> {
  // The in-process model has its own, longer load budget (embed-local.ts) and cannot be warmed from outside: unchanged.
  if (cfg.provider !== "ollama") return { embedder: embedderFor(cfg, env) };
  return { embedder: embedderFor({ ...cfg, timeoutMs: Math.min(cfg.timeoutMs, ms + 250) }, env), deadlineMs: ms, onSlow: () => { warmEmbedder(cfg, env); } };
}

/**
 * The web panel's OPT-IN approve path (`opengate panel serve --approve`, policy `approvals.panel: true`).
 *
 * Off by default, and when off none of this is reachable (`/api/approve/*` is a 404). When on, answering an ask from
 * the browser needs ALL of:
 *  1. the home policy says `approvals.panel: true` (an agent editing it is a governance change the gate asks about);
 *  2. the server was started by the operator: `agentRefusal` passed (no agent variable AND a real terminal on stdin);
 *  3. a ONE-TIME approve token, printed only to that terminal — never in the URL, the ledger, a log or any API reply.
 *     Spending it (`/api/approve/unlock`) opens a short in-memory approve session; five wrong tokens lock the path
 *     until the server restarts;
 *  4. for every answer: that session cookie, the CSRF header (HMAC bound to the panel cookie), a same-origin `Origin`,
 *     a JSON body, and — when a TOTP is configured — a fresh TOTP code to APPROVE (deny never needs one);
 *  5. the peer check below: the process on the other end of the TCP connection must not carry an agent identity.
 *
 * The answer itself goes through `live.decide()` — the SAME verification Telegram's button and `opengate live` use: the
 * server mints the signed callback (nonce + command hash + expiry, `approval-secret`) from the ledger's own live record
 * and verifies it against that record, so what is approved is exactly the stored call (the gate later spends it only for
 * the identical call). Forged / stale / team / already-answered → refused with a receipt; first answer wins. The receipt
 * is the same `ApprovalDecision {nonce, decision, via}` row as every channel, `via:"panel-web"`.
 *
 * TAMPER-EVIDENT, NOT TAMPER-PROOF (CLAUDE.md rule 3): an agent is the same Unix user. What keeps it out is that the
 * token never leaves the operator's terminal, the server will not start from an agent session, and on Linux a request
 * from a process (or ancestor) carrying an agent variable is refused. An agent that scrubs its environment AND learns
 * the terminal token has beaten the design — the gate's other alarms (policy change, receipts) are what remain.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import type { Socket } from "node:net";
import type { Ledger } from "./ledger.ts";
import { approvalSecret, signCallback } from "./approval-sign.ts";
import { liveApprovals } from "./approval-state.ts";
import { decide, type DecideResult } from "./live.ts";
import { hasAgentEnv } from "./actor.ts";

export const APPROVE_SESSION_MS = 10 * 60_000;
export const UNLOCK_MAX_FAILS = 5;
export const APPROVE_VIA = "panel-web";

export type PeerVerdict = "agent" | "clean" | "unknown";
export type PeerCheck = (socket: Socket) => PeerVerdict;

const eq = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** 10 characters from an alphabet without look-alikes (~50 bits), shown as `XXXXX-XXXXX`. */
export function newApproveToken(): string {
  const A = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const b = randomBytes(10);
  let s = "";
  for (const x of b) s += A[x % A.length];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
const normToken = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

function environOf(pid: number): Record<string, string> | null {
  try {
    const out: Record<string, string> = {};
    for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      const i = kv.indexOf("=");
      if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return out;
  } catch { return null; }
}
function ppidOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const m = /\) \S+ (\d+) /.exec(stat.slice(stat.lastIndexOf(")")));
    return m ? Number(m[1]) : null;
  } catch { return null; }
}
/** inode of the client end of a loopback connection (client port → our port), from /proc/net/tcp{,6}. */
function clientInode(clientPort: number, serverPort: number): string | null {
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 10) continue;
      const lp = parseInt(c[1]!.split(":")[1] ?? "", 16);
      const rp = parseInt(c[2]!.split(":")[1] ?? "", 16);
      if (lp === clientPort && rp === serverPort) return c[9]!;
    }
  }
  return null;
}
function pidsOwning(inode: string): number[] {
  const want = `socket:[${inode}]`;
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      for (const fd of readdirSync(`/proc/${d}/fd`)) {
        try { if (readlinkSync(`/proc/${d}/fd/${fd}`) === want) { out.push(Number(d)); break; } } catch { /* fd closed meanwhile */ }
      }
    } catch { /* another user's process, or gone */ }
  }
  return out;
}

/**
 * Who is on the other end of this connection? Linux only: find the owning pid of the client socket and look for an agent
 * variable (OPENGATE_AGENT, CLAUDECODE, CODEX_*, …) in its environment and in up to 8 ancestors (so
 * `env -u CLAUDECODE curl` inside an agent shell is still caught by the shell above it).
 * "agent" = carries an agent identity; "clean" = resolved and none found; "unknown" = could not tell (not Linux, a pid
 * owned by another user, a race). The approve path treats "unknown" as a refusal unless the operator opted out at start.
 */
export const linuxPeerCheck: PeerCheck = (socket) => {
  if (process.platform !== "linux") return "unknown";
  try {
    const cp = socket.remotePort, sp = socket.localPort;
    if (!cp || !sp) return "unknown";
    const inode = clientInode(cp, sp);
    if (!inode || inode === "0") return "unknown";
    const pids = pidsOwning(inode);
    if (!pids.length) return "unknown";
    for (const first of pids) {
      let pid: number | null = first;
      for (let depth = 0; pid && pid > 1 && depth < 9; depth++) {
        const env = environOf(pid);
        if (!env) { if (depth === 0) return "unknown"; break; }
        if (hasAgentEnv(env)) return "agent";
        pid = ppidOf(pid);
      }
    }
    return "clean";
  } catch { return "unknown"; }
};

export type ApproveGate = {
  readonly token: string;
  /** Spend the one-time token. */
  unlock: (given: string, now: number) => { ok: true; sid: string; expires: number } | { ok: false; status: number; message: string };
  session: (sid: string, now: number) => boolean;
  /** Answer one pending ask by its 8-character id. */
  answer: (ledger: Ledger, home: string, input: { id8: string; decision: string; code?: string }, sid: string, now: number) => DecideResult;
  readonly locked: boolean;
};

export function makeApproveGate(opts: { token?: string; sessionMs?: number } = {}): ApproveGate {
  const token = opts.token ?? newApproveToken();
  let spent = false;
  let fails = 0;
  const sessions = new Map<string, { exp: number; code: string }>();
  const pairFails = { n: 0 };
  return {
    token,
    get locked() { return fails >= UNLOCK_MAX_FAILS; },
    unlock(given, now) {
      if (fails >= UNLOCK_MAX_FAILS) return { ok: false, status: 429, message: "Too many wrong tokens — approving from the panel is locked until the server is restarted." };
      if (spent) return { ok: false, status: 409, message: "The approve token was already used. Restart `opengate panel serve --approve` for a new one." };
      if (!eq(normToken(given), normToken(token))) { fails++; return { ok: false, status: 401, message: "Wrong approve token." }; }
      spent = true;
      const sid = randomBytes(24).toString("hex");
      const exp = now + (opts.sessionMs ?? APPROVE_SESSION_MS);
      sessions.set(sid, { exp, code: randomBytes(12).toString("hex") });
      return { ok: true, sid, expires: exp };
    },
    session(sid, now) {
      const s = sessions.get(sid);
      if (!s) return false;
      if (s.exp <= now) { sessions.delete(sid); return false; }
      return true;
    },
    answer(ledger, home, input, sid, now) {
      const s = sessions.get(sid);
      if (!s || s.exp <= now) return { status: 401, body: { ok: false, message: "Unlock first: enter the approve token printed in the terminal." } };
      if (input.decision !== "approve" && input.decision !== "deny") return { status: 400, body: { ok: false, message: "decision must be approve or deny" } };
      if (!/^[0-9a-f]{8}$/.test(input.id8)) return { status: 400, body: { ok: false, message: "bad id" } };
      const hits = liveApprovals(ledger, now).filter((a) => a.nonce.startsWith(input.id8));
      if (hits.length !== 1) return { status: 409, body: { ok: false, message: hits.length ? "Ambiguous id — answer it in the terminal." : "No longer waiting — answered, or it ran out (silence is a deny)." } };
      const a = hits[0]!;
      const secret = approvalSecret(home);
      const data = signCallback(secret, { nonce: a.nonce, cmdHash: a.cmdHash, expiresAt: a.expiresAt }, input.decision);
      // TOTP, when configured, is asked inside decide() and wins; otherwise this unlocked session IS the second factor
      // (the secret the agent cannot read), expressed as the pairing code decide() already knows.
      const code = typeof input.code === "string" && input.code ? input.code : s.code;
      return decide(ledger, home, { data, code }, now, { pairCode: s.code, pairFails }, APPROVE_VIA);
    },
  };
}



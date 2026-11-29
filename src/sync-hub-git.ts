/**
 * git:<url> hub — the folder layout inside a private repository.
 *
 * A working clone lives under $OPENGATE_HOME/sync/git/<hash of url>. Every device writes only its own
 * `<fp8>/` directory, so two devices never edit the same file and a push race is resolved by fetching and
 * re-applying our one new file on top of the remote (never a content merge). Reads fetch first.
 * We handle no credentials: git runs through execFile (never a shell) and the user's credential helper
 * or SSH agent authenticates. An address carrying a password in its userinfo is refused.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "./redact.ts";
import { FolderHub, validDevice, validMailbox, validSeq, type HubRecord, type SyncHub } from "./sync-hub.ts";

export type GitExecutor = (argv: string[], opts: { cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

export const realGit: GitExecutor = (argv, opts) => new Promise((done, reject) => {
  execFile("git", argv, {
    cwd: opts.cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
    // No prompt can ever be answered here: fail instead of hanging on a TTY we do not have.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: process.env.GIT_ASKPASS ?? "", LC_ALL: "C" },
  }, (err, stdout, stderr) => {
    if (err && typeof (err as { code?: unknown }).code !== "number") return reject(err);
    done({ code: typeof (err as { code?: unknown } | null)?.code === "number" ? (err as { code: number }).code : 0, stdout, stderr });
  });
});

const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "protocol.ext.allow=never", "-c", "core.fsmonitor=false"];
const IDENT = ["-c", "user.name=opengate", "-c", "user.email=opengate@localhost"];

export function validGitUrl(url: string): void {
  if (!url || url.startsWith("-") || /[\s\0]/.test(url)) throw new Error("invalid git hub address");
  if (/^ext::/i.test(url) || /^fd::/i.test(url)) throw new Error("unsupported git transport");
  // ssh://git@host/... and git@host:path carry only a user name (the key does the rest); an https address that carries a password is refused.
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)@/i.exec(url);
  if (m && m[1]!.includes(":")) throw new Error("git hub address must not contain a password; use your git credential helper or SSH key");
}

export const gitCloneDir = (home: string, url: string): string => join(home, "sync", "git", createHash("sha256").update(url).digest("hex").slice(0, 16));

export class GitHub implements SyncHub {
  readonly address: string;
  readonly url: string;
  readonly dir: string;
  private readonly folder: FolderHub;
  private readonly git: GitExecutor;
  private chain: Promise<unknown> = Promise.resolve();
  private branch = "";

  constructor(url: string, home: string, git: GitExecutor = realGit) {
    validGitUrl(url);
    this.url = url;
    this.address = `git:${url}`;
    this.dir = gitCloneDir(home, url);
    this.folder = new FolderHub(this.dir);
    this.git = git;
  }

  private async run(args: string[], tolerate = false): Promise<string> {
    const r = await this.git([...SAFE, ...args], { cwd: this.dir });
    if (r.code !== 0 && !tolerate) throw new Error(redact(`git ${args[0]} failed (${r.code}): ${r.stderr.trim().split("\n").slice(-2).join(" ")}`));
    return r.code === 0 ? r.stdout : "";
  }

  /** Serialises this process's operations on the clone. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async ensureClone(): Promise<void> {
    if (existsSync(join(this.dir, ".git"))) return;
    mkdirSync(join(this.dir, ".."), { recursive: true, mode: 0o700 });
    const r = await this.git([...SAFE, "clone", "--quiet", "--", this.url, this.dir], {});
    if (r.code !== 0) throw new Error(redact(`git clone failed (${r.code}): ${r.stderr.trim().split("\n").slice(-2).join(" ")}`));
  }

  /** Fetch, and make the working tree equal to the remote branch. An unpushed local commit is dropped: put() redoes it. */
  private async refresh(): Promise<void> {
    await this.ensureClone();
    this.branch = (await this.run(["symbolic-ref", "--short", "HEAD"])).trim() || "main";
    await this.run(["fetch", "--quiet", "origin"]);
    const remote = await this.git([...SAFE, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${this.branch}`], { cwd: this.dir });
    if (remote.code === 0) await this.run(["reset", "--hard", "--quiet", `refs/remotes/origin/${this.branch}`]);
    else await this.run(["clean", "-fdq", "--", "."], true);
  }

  private async publish(paths: string[], message: string, apply: () => Promise<void>): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await this.refresh(); // lost a push race: take the remote's state, re-apply our one change
      await apply();
      await this.run(["add", "-A", "--", ...paths]);
      const staged = await this.git([...SAFE, "diff", "--cached", "--quiet"], { cwd: this.dir });
      if (staged.code === 0) return; // nothing to publish
      await this.run([...IDENT, "commit", "--quiet", "--no-verify", "-m", message]);
      const push = await this.git([...SAFE, "push", "--quiet", "origin", `HEAD:refs/heads/${this.branch}`], { cwd: this.dir });
      if (push.code === 0) return;
      if (attempt === 5 || !/non-fast-forward|fetch first|rejected|failed to update ref|cannot lock ref/i.test(push.stderr)) {
        await this.refresh().catch(() => undefined);
        throw new Error(redact(`git push failed (${push.code}): ${push.stderr.trim().split("\n").slice(-2).join(" ")}`));
      }
    }
  }

  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    validDevice(device);
    validSeq(seq);
    return this.exclusive(async () => {
      await this.refresh();
      await this.publish([`${device}/${seq}.ogr`], `record ${device}/${seq}`, async () => { await this.folder.put(device, seq, blob); });
    });
  }

  async heads(): Promise<Record<string, number>> { return this.exclusive(async () => { await this.refresh(); return this.folder.heads(); }); }
  async get(device: string, afterSeq: number): Promise<HubRecord[]> { validDevice(device); return this.exclusive(async () => { await this.refresh(); return this.folder.get(device, afterSeq); }); }
  async list(device: string): Promise<number[]> { validDevice(device); return this.exclusive(async () => { await this.refresh(); return this.folder.list(device); }); }

  async pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> {
    validMailbox(token, name);
    return this.exclusive(async () => {
      await this.refresh();
      await this.publish([`.pair/${token}/${name}.json`], `pair ${name}`, async () => { await this.folder.pairPut(token, name, blob); });
    });
  }

  async pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> {
    validMailbox(token, name);
    return this.exclusive(async () => { await this.refresh(); return this.folder.pairGet(token, name); });
  }

  async pairClear(mailbox: string): Promise<void> {
    validMailbox(mailbox, "offer");
    return this.exclusive(async () => {
      await this.refresh();
      await this.publish([`.pair/${mailbox}`], "pair done", async () => { await this.folder.pairClear(mailbox); });
    });
  }
}

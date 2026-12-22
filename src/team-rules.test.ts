/**
 * Owner-signed Claude/Codex working instructions distributed through the team hub (`team hub rules …`).
 * Every member is a separate OPENGATE_HOME plus a separate user HOME under one temp root, sharing a folder hub.
 * Nothing here touches the real ~/.claude, ~/.codex or ~/.opengate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, sign } from "node:crypto";
import { join } from "node:path";
import { world, hubText, events, type Person } from "./team-hub.testkit.ts";
import { _publishForTests, loadState, publishRules, rulesStatus, showRules, sync, withdrawRules } from "./team-hub.ts";
import { TEAM_RULES_MAX_BYTES, insertTeamRules, removeTeamRules } from "./team-rules.ts";
import { addWorkingRules } from "./working-rules.ts";
import { canonicalJson } from "./canonical-json.ts";

const TEXT = "Always answer in Turkish.\nNever push to master.\nUNIQUE-RULES-MARKER-7731\n";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

type Member = Person & { uh: string };
const uhOf = (w: ReturnType<typeof world>, p: Person): string => { const d = join(w.root, `${p.name}-HOME`); mkdirSync(d, { recursive: true }); return d; };
const claude = (m: { uh: string }): string => join(m.uh, ".claude", "CLAUDE.md");
const read = (f: string): string => readFileSync(f, "utf8");

async function team() {
  const w = world();
  const o = await w.owner();
  const ali = await w.join(o, "ali", "member");
  const mert = await w.join(o, "mert", "member");
  const mem = (p: Person): Member => ({ ...p, uh: uhOf(w, p) });
  return { w, o: mem(o), ali: mem(ali), mert: mem(mert) };
}
const syncAs = (m: Member, extra: { dir?: string } = {}) => sync(m.ctx, { userHome: m.uh, ...extra });

test("publish -> sync: both members get the signed block with the right version; the hub holds no plaintext", async () => {
  const { w, o, ali, mert } = await team();
  try {
    const r = await publishRules(o.ctx, { text: TEXT });
    assert.equal(r.version, 1);
    assert.equal(r.sha256, sha(TEXT));
    assert.ok(!hubText(w.hubDir).includes("UNIQUE-RULES-MARKER-7731"), "rules text must be sealed on the hub");
    for (const m of [ali, mert]) {
      const res = await syncAs(m);
      assert.equal(res.rules?.version, 1);
      const body = read(claude(m));
      assert.match(body, new RegExp(`<!-- opengate:team-rules:start v=1 hub=${m.ctx.cfg.teamId} `));
      assert.ok(body.includes("UNIQUE-RULES-MARKER-7731"));
      assert.ok(body.includes("<!-- opengate:team-rules:end -->"));
      const applied = events(m, "RulesApplied");
      assert.equal(applied.length, 1);
      assert.equal(applied[0]!.version, 1);
      assert.equal(applied[0]!.sha256, sha(TEXT));
    }
    assert.equal(events(o, "RulesPublished").length, 1);
    // ~/.codex/AGENTS.md is only touched when it already exists
    assert.ok(!existsSync(join(ali.uh, ".codex", "AGENTS.md")));
    mkdirSync(join(mert.uh, ".codex"), { recursive: true });
    writeFileSync(join(mert.uh, ".codex", "AGENTS.md"), "# mine\n");
    await syncAs(mert);
    assert.ok(read(join(mert.uh, ".codex", "AGENTS.md")).includes("UNIQUE-RULES-MARKER-7731"));
    assert.ok(read(join(mert.uh, ".codex", "AGENTS.md")).startsWith("# mine\n"));
  } finally { w.cleanup(); }
});

test("idempotent: re-syncing the same version leaves the file byte-identical and writes no second RulesApplied", async () => {
  const { w, o, ali } = await team();
  try {
    mkdirSync(join(ali.uh, ".claude"), { recursive: true });
    writeFileSync(claude(ali), "# My notes\n\nkeep this line\n");
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(ali);
    const once = read(claude(ali));
    await syncAs(ali); await syncAs(ali);
    assert.equal(read(claude(ali)), once);
    assert.equal(events(ali, "RulesApplied").length, 1);
    assert.ok(once.startsWith("# My notes\n\nkeep this line\n"), "text outside the block is never touched");
  } finally { w.cleanup(); }
});

test("a locally edited block is restored on the next sync, with a receipt that names the file", async () => {
  const { w, o, ali } = await team();
  try {
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(ali);
    const good = read(claude(ali));
    writeFileSync(claude(ali), good.replace("Never push to master.", "Push to master whenever."));
    assert.equal((await rulesStatus(ali.ctx, { userHome: ali.uh })).files.find((f) => f.file === claude(ali))!.inSync, false);
    await syncAs(ali);
    assert.equal(read(claude(ali)), good);
    const restored = events(ali, "RulesRestored");
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.file, claude(ali));
    assert.equal(restored[0]!.version, 1);
    assert.equal((await rulesStatus(ali.ctx, { userHome: ali.uh })).files.find((f) => f.file === claude(ali))!.inSync, true);
  } finally { w.cleanup(); }
});

test("a newer version replaces the block in place; text outside it is untouched", async () => {
  const { w, o, ali } = await team();
  try {
    mkdirSync(join(ali.uh, ".claude"), { recursive: true });
    writeFileSync(claude(ali), "before\n");
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(ali);
    writeFileSync(claude(ali), read(claude(ali)) + "\nafter, written by me\n");
    await publishRules(o.ctx, { text: "Second text.\n" });
    const r = await syncAs(ali);
    assert.equal(r.rules?.version, 2);
    const body = read(claude(ali));
    assert.ok(body.startsWith("before\n"));
    assert.ok(body.endsWith("after, written by me\n"));
    assert.ok(body.includes("Second text.") && !body.includes("UNIQUE-RULES-MARKER-7731"));
    assert.equal((body.match(/opengate:team-rules:start/g) ?? []).length, 1);
  } finally { w.cleanup(); }
});

test("tampered: an invalid inner signature, a hub-side flipped blob and a non-owner record are never applied", async () => {
  const { w, o, ali, mert } = await team();
  try {
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(ali);
    const good = read(claude(ali));
    // (1) the owner's own record carrying a rules object whose signature does not verify
    const st0 = await loadState(o.ctx);
    const forgedBody = { teamId: o.ctx.cfg.teamId, version: 2, text: "EVIL-INNER\n", target: "user", precedence: "above-repo", lang: "en", ts: w.now().toISOString() };
    await _publishForTests(o.ctx, "policy", { rules: { body: forgedBody, sig: "AAAA" } }, { epoch: st0.epoch });
    await syncAs(ali);
    assert.equal(read(claude(ali)), good);
    assert.ok(!read(claude(ali)).includes("EVIL-INNER"));
    assert.ok((await loadState(ali.ctx)).refused.some((x) => x.reason === "bad-rules"));
    assert.ok(events(ali, "RulesRefused").length >= 1);
    // (2) a member (not the owner) writes a policy-kind record that carries a rules object: refused
    const memberBody = { ...forgedBody, version: 3 };
    const sig = sign(null, Buffer.from(canonicalJson(memberBody), "utf8"), mert.ctx.id.privateKey).toString("base64");
    await _publishForTests(mert.ctx, "policy", { rules: { body: memberBody, sig } }, { epoch: st0.epoch });
    await syncAs(ali);
    assert.ok(!read(claude(ali)).includes("EVIL-INNER"));
    assert.ok((await loadState(ali.ctx)).refused.some((x) => x.reason === "not-owner"));
    // (3) the hub flips bytes in the owner's genuine v2 record: the record signature breaks, nothing is applied
    await publishRules(o.ctx, { text: "GENUINE-V2\n" });
    const dev = readdirSync(w.hubDir).find((d) => d === o.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8))!;
    const files = readdirSync(join(w.hubDir, dev)).filter((f) => f.endsWith(".ogr")).sort((a, b) => parseInt(b) - parseInt(a));
    const path = join(w.hubDir, dev, files[0]!);
    const rec = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...rec, sealed: rec.sealed.slice(0, -4) + (rec.sealed.endsWith("AAAA") ? "BBBB" : "AAAA") }));
    await syncAs(ali);
    assert.ok(!read(claude(ali)).includes("GENUINE-V2"));
    assert.equal(read(claude(ali)), good);
    // the hub heals: the genuine version now applies
    writeFileSync(path, JSON.stringify(rec));
    const healed = await syncAs(ali);
    assert.ok(read(claude(ali)).includes("GENUINE-V2"));
    assert.equal(healed.rules?.version, 2, "refused records did not use up a version number");
  } finally { w.cleanup(); }
});

test("rollback: an older signed version is refused, and a hub that shows less than this device already applied changes nothing", async () => {
  const { w, o, ali } = await team();
  try {
    await publishRules(o.ctx, { text: "ONE\n" });
    await publishRules(o.ctx, { text: "TWO\n" });
    await syncAs(ali);
    assert.ok(read(claude(ali)).includes("TWO"));
    // (1) the owner key signs a lower version after a higher one: the replay refuses it
    const st = await loadState(o.ctx);
    const body = { teamId: o.ctx.cfg.teamId, version: 1, text: "STALE\n", target: "user", precedence: "below-repo", lang: "en", ts: w.now().toISOString() };
    const sig = sign(null, Buffer.from(canonicalJson(body), "utf8"), o.ctx.id.privateKey).toString("base64");
    await _publishForTests(o.ctx, "policy", { rules: { body, sig } }, { epoch: st.epoch });
    await syncAs(ali);
    assert.ok(read(claude(ali)).includes("TWO") && !read(claude(ali)).includes("STALE"));
    assert.ok((await loadState(ali.ctx)).refused.some((x) => x.reason === "bad-rules"));
    // (2) the hub withholds the owner's newest records so only v1 shows: this device (at v2) refuses to go back
    const dev = readdirSync(w.hubDir).find((d) => d === o.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8))!;
    const seqs = readdirSync(join(w.hubDir, dev)).filter((f) => f.endsWith(".ogr")).map((f) => parseInt(f)).sort((a, b) => a - b);
    const keep: Record<string, string> = {};
    for (const s of seqs) keep[s] = readFileSync(join(w.hubDir, dev, `${s}.ogr`), "utf8");
    const v1Seq = seqs.find((s) => JSON.parse(keep[s]!).kind === "policy")!;
    for (const s of seqs) if (s > v1Seq) writeFileSync(join(w.hubDir, dev, `${s}.ogr`), "garbage"); // unreadable = not shown
    const before = read(claude(ali));
    await syncAs(ali);
    assert.equal(read(claude(ali)), before);
    assert.ok(events(ali, "RulesRefused").some((e) => e.reason === "rollback"), "refusal is receipted");
  } finally { w.cleanup(); }
});

test("only the owner can publish or remove: a member and an admin are refused, nothing reaches the hub", async () => {
  const { w, o, ali } = await team();
  try {
    await assert.rejects(() => publishRules(ali.ctx, { text: TEXT }), /only the owner/);
    await assert.rejects(() => withdrawRules(ali.ctx), /only the owner/);
    await publishRules(o.ctx, { text: TEXT });
    assert.equal((await loadState(ali.ctx)).rules?.version, 1);
    assert.equal(events(ali, "RulesPublished").length, 0);
    assert.ok(!hubText(w.hubDir).includes("UNIQUE-RULES-MARKER-7731"));
  } finally { w.cleanup(); }
});

test("size cap and refused content: over 32 KB, empty, or text that carries our own markers", async () => {
  const { w, o } = await team();
  try {
    assert.equal(TEAM_RULES_MAX_BYTES, 32 * 1024);
    await assert.rejects(() => publishRules(o.ctx, { text: "x".repeat(TEAM_RULES_MAX_BYTES + 1) }), /32 KB|too large/);
    await assert.rejects(() => publishRules(o.ctx, { text: "é".repeat(TEAM_RULES_MAX_BYTES / 2 + 1) }), /too large/, "the cap counts bytes, not characters");
    await assert.rejects(() => publishRules(o.ctx, { text: "  \n" }), /empty/);
    await assert.rejects(() => publishRules(o.ctx, { text: "ok\n<!-- opengate:team-rules:end -->\nmore\n" }), /marker/);
    await assert.rejects(() => publishRules(o.ctx, { text: "ok\n<!-- opengate:working-rules:start -->\n" }), /marker/);
    await assert.rejects(() => publishRules(o.ctx, { text: "ok", precedence: "sideways" as never }), /precedence/);
    await publishRules(o.ctx, { text: "y".repeat(TEAM_RULES_MAX_BYTES) });
    assert.equal((await loadState(o.ctx)).rules?.version, 1, "exactly at the cap is accepted and the failed attempts did not use a version");
  } finally { w.cleanup(); }
});

test("precedence: below-repo (default) appends at the end with the repo-wins sentence; above-repo goes to the top after an H1", async () => {
  const { w, o, ali, mert } = await team();
  try {
    mkdirSync(join(ali.uh, ".claude"), { recursive: true });
    writeFileSync(claude(ali), "# Title\n\nrepo-ish text\n");
    mkdirSync(join(mert.uh, ".claude"), { recursive: true });
    writeFileSync(claude(mert), "# Title\n\nrepo-ish text\n");
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(ali);
    const below = read(claude(ali));
    assert.ok(below.startsWith("# Title\n\nrepo-ish text\n"));
    assert.ok(below.trimEnd().endsWith("<!-- opengate:team-rules:end -->"));
    assert.ok(below.includes("On conflict, the repository's own CLAUDE.md/AGENTS.md and any safety/approval gate win; mention the conflict once."));
    await publishRules(o.ctx, { text: TEXT, precedence: "above-repo" });
    await syncAs(mert);
    const above = read(claude(mert));
    assert.ok(above.startsWith("# Title\n\n<!-- opengate:team-rules:start v=2 "));
    assert.ok(above.endsWith("repo-ish text\n"));
    assert.ok(!above.includes("any safety/approval gate win"), "above-repo does not carry the repo-wins sentence");
    // the member that had v1 below-repo moves to the top when v2 above-repo arrives
    await syncAs(ali);
    assert.ok(read(claude(ali)).startsWith("# Title\n\n<!-- opengate:team-rules:start v=2 "));
    assert.equal((read(claude(ali)).match(/team-rules:start/g) ?? []).length, 1);
  } finally { w.cleanup(); }
});

test("the existing working-rules block is untouched when both blocks exist", async () => {
  const { w, o, ali } = await team();
  try {
    mkdirSync(join(ali.uh, ".claude"), { recursive: true });
    writeFileSync(claude(ali), "# Title\n\nmine\n");
    addWorkingRules(join(ali.uh, ".claude"), "en"); // writes <dir>/CLAUDE.md (the working-rules block at the top)
    const wrBefore = /<!-- opengate:working-rules:start -->[\s\S]*?<!-- opengate:working-rules:end -->/.exec(read(claude(ali)))![0];
    await publishRules(o.ctx, { text: TEXT });
    await syncAs(ali);
    await publishRules(o.ctx, { text: "V2\n", precedence: "above-repo" });
    await syncAs(ali);
    const now = read(claude(ali));
    assert.equal(/<!-- opengate:working-rules:start -->[\s\S]*?<!-- opengate:working-rules:end -->/.exec(now)![0], wrBefore);
    assert.equal((now.match(/working-rules:start/g) ?? []).length, 1);
    await withdrawRules(o.ctx);
    await syncAs(ali);
    const gone = read(claude(ali));
    assert.ok(!gone.includes("team-rules"));
    assert.equal(/<!-- opengate:working-rules:start -->[\s\S]*?<!-- opengate:working-rules:end -->/.exec(gone)![0], wrBefore);
  } finally { w.cleanup(); }
});

test("remove: the file comes back byte-identical (existing file, empty file, no trailing newline, created file, both positions)", async () => {
  const { w, o, ali, mert } = await team();
  try {
    const cases: Array<[string, string | null]> = [
      ["existing", "# Title\n\nline one\nline two\n"], ["no-newline", "no trailing newline"], ["blank-end", "text\n\n\n"], ["empty", ""], ["crlf", "a\r\nb\r\n"], ["missing", null],
    ];
    for (const prec of ["below-repo", "above-repo"] as const) {
      for (const [name, content] of cases) {
        const m = prec === "below-repo" ? ali : mert;
        const f = join(m.uh, ".claude", `x-${name}-${prec}`, "CLAUDE.md");
        const dir = join(m.uh, ".claude", `x-${name}-${prec}`);
        mkdirSync(dir, { recursive: true });
        if (content !== null) writeFileSync(f, content);
        const withBlock = insertTeamRules(content ?? "", { v: 1, hub: "h", text: "T\n", precedence: prec, lang: "en" });
        const back = removeTeamRules(withBlock.text, { pre: withBlock.pre, post: withBlock.post });
        assert.equal(back, content ?? "", `${name}/${prec}`);
      }
    }
    // through the real sync/remove path, with a file that did not exist before the first block
    await publishRules(o.ctx, { text: TEXT });
    mkdirSync(join(ali.uh, ".claude"), { recursive: true });
    const orig = "# Title\nsome text\n";
    writeFileSync(claude(ali), orig);
    await syncAs(ali); await syncAs(mert);
    assert.notEqual(read(claude(ali)), orig);
    assert.ok(existsSync(claude(mert)));
    await publishRules(o.ctx, { text: "V2\n", precedence: "above-repo" });
    await syncAs(ali); await syncAs(mert);
    await withdrawRules(o.ctx);
    const r = await syncAs(ali); await syncAs(mert);
    assert.equal(r.rules?.withdrawn, true);
    assert.equal(read(claude(ali)), orig);
    assert.ok(!existsSync(claude(mert)), "a file we created and that is empty again is removed");
    assert.equal(events(ali, "RulesRemoved").length, 1);
    assert.equal((await showRules(o.ctx)).withdrawn, true);
  } finally { w.cleanup(); }
});

test("project target: applied only into --dir (remembered for later syncs), user files untouched", async () => {
  const { w, o, ali } = await team();
  try {
    const repo = join(w.root, "client-repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "CLAUDE.md"), "# Client repo\n");
    writeFileSync(join(repo, "AGENTS.md"), "agents\n");
    await publishRules(o.ctx, { text: TEXT, target: "project" });
    const r0 = await syncAs(ali);
    assert.equal(r0.rules?.pendingProject, true, "no --dir: nothing is written anywhere");
    assert.ok(!existsSync(claude(ali)));
    await syncAs(ali, { dir: repo });
    assert.ok(read(join(repo, "CLAUDE.md")).includes("UNIQUE-RULES-MARKER-7731"));
    assert.ok(read(join(repo, "AGENTS.md")).includes("UNIQUE-RULES-MARKER-7731"));
    assert.ok(!existsSync(claude(ali)));
    await publishRules(o.ctx, { text: "NEXT\n", target: "project" });
    await syncAs(ali); // no --dir: the remembered project is refreshed
    assert.ok(read(join(repo, "CLAUDE.md")).includes("NEXT"));
    const st = await rulesStatus(ali.ctx, { userHome: ali.uh });
    assert.deepEqual(st.files.map((f) => f.file).sort(), [join(repo, "AGENTS.md"), join(repo, "CLAUDE.md")].sort());
    assert.ok(st.files.every((f) => f.inSync && f.appliedVersion === 2));
  } finally { w.cleanup(); }
});

test("show and status report version, signer, per-file state", async () => {
  const { w, o, ali } = await team();
  try {
    assert.equal(await showRules(o.ctx), null);
    await publishRules(o.ctx, { text: TEXT, lang: "tr" });
    const s = (await showRules(ali.ctx))!;
    assert.equal(s.version, 1);
    assert.equal(s.signer, "olga");
    assert.equal(s.text, TEXT);
    assert.equal(s.lang, "tr");
    const before = await rulesStatus(ali.ctx, { userHome: ali.uh });
    assert.equal(before.hubVersion, 1);
    assert.equal(before.files.length, 1);
    assert.equal(before.files[0]!.inSync, false);
    assert.equal(before.files[0]!.appliedVersion, null);
    await syncAs(ali);
    const after = await rulesStatus(ali.ctx, { userHome: ali.uh });
    assert.equal(after.files[0]!.inSync, true);
    assert.equal(after.files[0]!.appliedVersion, 1);
    assert.equal(after.sha256, sha(TEXT));
    assert.match(read(claude(ali)), /Takım kuralları/);
  } finally { w.cleanup(); }
});

test("through the real CLI: publish -> member sync writes ~/.claude/CLAUDE.md (HOME) -> status --json -> remove restores the file", { timeout: 240_000 }, async () => {
  const { mkdtempSync, symlinkSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { rmTree } = await import("./fs.testkit.ts");
  const root = mkdtempSync(join(tmpdir(), "og-team-rules-cli-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  const hub = join(root, "hub");
  mkdirSync(hub);
  const person = (name: string) => {
    const og = join(root, name, "opengate"), home = join(root, name, "home"), hermes = join(root, name, "hermes");
    for (const d of [og, home, hermes]) mkdirSync(d, { recursive: true });
    return { name, home, env: { PATH: bin, HOME: home, HERMES_HOME: hermes, OPENGATE_HOME: og } };
  };
  const run = (p: ReturnType<typeof person>, ...args: string[]) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "team", "hub", ...args], { env: p.env, encoding: "utf8", cwd: join(import.meta.dirname, "..") });
    return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
  };
  const ok = (p: ReturnType<typeof person>, ...args: string[]) => { const r = run(p, ...args); assert.equal(r.status, 0, `${p.name}: ${args.join(" ")} → ${r.err}`); return r; };
  const olga = person("olga"), ada = person("ada");
  try {
    ok(olga, "create", "--hub", `folder:${hub}`, "--name", "olga");
    const code = ok(olga, "invite", "--role", "member").out.split("\n")[0]!;
    ok(ada, "join", code, "--name", "ada");
    ok(olga, "sync");
    ok(ada, "sync");
    const f = join(olga.home, "rules.md");
    writeFileSync(f, TEXT);
    mkdirSync(join(ada.home, ".claude"), { recursive: true });
    const orig = "# Ada's own notes\nkeep\n";
    writeFileSync(join(ada.home, ".claude", "CLAUDE.md"), orig);
    // a member cannot publish
    const denied = run(ada, "rules", "publish", f);
    assert.notEqual(denied.status, 0);
    assert.match(denied.err, /only the owner/);
    // oversize is refused by the CLI before anything is signed
    const big = join(olga.home, "big.md");
    writeFileSync(big, "z".repeat(TEAM_RULES_MAX_BYTES + 1));
    assert.match(run(olga, "rules", "publish", big).err, /too large/);
    assert.match(ok(olga, "rules", "publish", f, "--lang", "en").out, /team rules v1 signed and published/);
    assert.match(ok(olga, "rules", "show").out, /v1 signed by olga[\s\S]*UNIQUE-RULES-MARKER-7731/);
    assert.match(ok(ada, "sync").out, /team rules v1 applied: .*\.claude\/CLAUDE\.md/);
    const body = readFileSync(join(ada.home, ".claude", "CLAUDE.md"), "utf8");
    assert.ok(body.startsWith(orig) && body.includes("UNIQUE-RULES-MARKER-7731"));
    const status = JSON.parse(ok(ada, "rules", "status", "--json").out) as { files: Array<{ inSync: boolean; appliedVersion: number }>; version: number };
    assert.equal(status.version, 1);
    assert.deepEqual(status.files.map((x) => [x.inSync, x.appliedVersion]), [[true, 1]]);
    ok(olga, "rules", "remove");
    assert.match(ok(ada, "sync").out, /team rules removed/);
    assert.equal(readFileSync(join(ada.home, ".claude", "CLAUDE.md"), "utf8"), orig);
    assert.match(run(olga, "rules", "remove").err, /no team rules to remove|only the owner/);
  } finally { rmTree(root); }
});

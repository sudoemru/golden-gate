/**
 * Review fixes for the D1 path guards (PR #17): regex run time on hostile input (fail-OPEN risk),
 * quoted operands with spaces, data-versus-command scoping, and the bypasses that were still open.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { PATH_GUARD_RULES, canonCommand, canonPath } from "./path-guard.ts";
import { bestOf, scalesLinearly, timed } from "./scaling.testkit.ts";

// canonCommand memoises per input; a fresh copy of the string defeats the cache for timing.
let fresh = 0;
const canonCommandFresh = (s: string) => canonCommand(s + " ".repeat(++fresh));

const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const RC = ".z" + "shrc";
const BRC = ".bash" + "rc";
const CL = ".cla" + "ude";
const SET = CL + "/settings.json";

// ── F17-1: run time ──────────────────────────────────────────────────────────
const N = 200_000;
let len = N;
const rep = (unit: string, tail = "", head = "") => {
  let s = "";
  while (s.length < len) s += unit;
  return head + s + tail;
};
const G = "~/" + RC;
const build = (): Record<string, string> => ({
  "$( x n": rep("$("), "redirect $(a) x n": rep("> $(a)", "", "echo x "), "redirect $(a) glued": rep("$(a)", "> x"), "> x n": rep(">"), ">$( x n": rep(">$("),
  "dq": rep('"'), "sq": rep("'"), "dq words": rep('"a b" '), "sq words": rep("'a b' "), "backslash": rep("\\"), "backslash nl": rep("\\\n"),
  "env -S quote": rep("env -S '"), "env -S pairs": rep("env -S 'a;b' "), " -S dq": rep(' -S "'),
  "sudo": rep("sudo "), "sudo -a": rep("sudo -a "), "pipe sudo -sh": rep("| sudo -sh "), "pipe sudo env": rep("| sudo env FOO=1 -x "),
  "wrapper chain": rep("sudo env nice time nohup "), "paren cp": rep("(cp ", G), "backtick cp": rep("`cp ", G), "subst cp": rep("$(cp ", G),
  "cp args": rep("a ", G, "cp "), "paren cp then ;": rep("(cp a ", "; echo " + G), "tee": rep("tee a "), "newlines": rep("\n"), "spaces": rep(" "), "nl space": rep("\n "),
  "cd": rep("cd a;"), "cd nl": rep("\ncd a\n"), "~/": rep("~/"), "${HOME": rep("${HOME"), "<<<'": rep("<<<'"), "bash -s here": rep("<<<'a' ", "", "bash -s "),
  "bash -c": rep("bash -c "), "ssh": rep("ssh h "), "ssh -o": rep("ssh -o "), "a/": rep("a/"), "a/../": rep("a/../"), "./": rep("./"), "/": rep("/"),
  "one word": rep("a"), "word/": rep("a", "/x"), "$'": rep("$'"), "$'a'": rep("$'a'"), " -c ": rep(" -c "), " -c -o x ": rep(" -c -o x "), "eval": rep("eval "),
  "a&&": rep("a&&"), "a|": rep("a|"), "A=1": rep("A=1 "), "! {": rep("! { "), "do": rep("do "), "dd of=": rep("dd of="), "sed -i": rep("sed -i "), "sed -i args": rep("a ", "", "sed -i "),
  "ln": rep("ln -s ", G), "crontab": rep("crontab "), "(crontab": rep("(crontab "), "env -u": rep("env -u a "), "env": rep("env "), "heredoc": rep("cat <<EOF\n"), "tee -a": rep("tee -a "),
  "> ": rep("> "), '> "': rep('> "', "", "echo "), "2>&1": rep("2>&1 "), "~x/": rep("~x/"), "claude/": rep(CL + "/"), "claude/x ": rep(CL + "/x "),
  "mix": rep("cp '~/.ssh x' \"$(a b)\" > "), "git config": rep("git config "), "defaults": rep("defaults write "), "launchctl": rep("launchctl "), "pushd": rep("pushd a;"),
  "ln -s a": rep("ln -s a ", G), "crontab words": rep("crontab -u a ", G), "mv dir": rep("mv " + CL + " ", G), "tar -C": rep("tar -C "),
});
const ADVERSARIAL = build();
len = N / 2;
const HALF = build();
len = N;
const compile = (p: string) => (p.startsWith("(?i)") ? new RegExp(p.slice(4), "i") : new RegExp(p));
const bashPatterns = PATH_GUARD_RULES.filter((r) => r.tool === "Bash").map((r) => compile(String(Object.values(r.argMatches ?? {})[0])));

// Best of three, in CPU time (scaling.testkit.ts): the suite runs files in parallel and a busy machine must not turn a 25 ms pass into a flake.
const best = (f: () => void): number => bestOf(f);

// What this guards is super-linear growth, not a slow machine: a shared Windows runner measured 206–285 ms here.
// Under 200 ms passes outright; above it, doubling the input may at most triple the time (linear ≈ 2×, quadratic ≈ 4×),
// under a hard 1 s ceiling.
// Above 200 ms the pair is timed interleaved and a failing pair is measured once more (scaling.testkit.ts,
// todo #117: timed apart, a burst of load on one side read as 9.6× on a Windows runner).
const scales = (label: string, first: number, full: () => void, half: () => void) => {
  if (first < 200) return;
  scalesLinearly(label, () => timed(full), () => timed(half), { ceiling: 1000 });
};

for (const [name, input] of Object.entries(ADVERSARIAL)) {
  test(`fast on 200 KB: ${name}`, () => {
    const tCanon = best(() => { canonCommandFresh(input); });
    scales("canonCommand", tCanon, () => { canonCommandFresh(input); }, () => { canonCommandFresh(HALF[name]); });
    const canon = canonCommand(input);
    const halfCanon = canonCommand(HALF[name]);
    const tPats = best(() => { for (const re of bashPatterns) re.test(canon); });
    scales("guard patterns", tPats, () => { for (const re of bashPatterns) re.test(canon); }, () => { for (const re of bashPatterns) re.test(halfCanon); });
  });
}

test("the redirect ReDoS input from the review finishes at once", () => {
  const cmd = "rm -rf ~; echo x > " + "$(a)".repeat(26);
  // CPU time, not wall time: this is a sync call, and a loaded host must not fail it. Exponential backtracking is seconds+ of CPU.
  assert.ok(timed(() => bash(cmd)) < 200);
});

test("canon text is computed once per input", () => {
  const cmd = "echo x " + "a ".repeat(50_000) + "> ~/" + RC;
  canonCommand(cmd);
  assert.ok(timed(() => { for (let i = 0; i < 200; i++) canonCommand(cmd); }) < 100);
});

// ── F17-2: quoted operands with a space ──────────────────────────────────────
for (const cmd of [
  `rm "/Users/x/My Projects/${SET}"`, `rm '/Users/x/My Projects/${SET}'`,
  `echo '{}' | tee "/Users/x/a b/${SET}"`, `cp /tmp/x "/Users/x/a b/${SET}"`,
  `mv /tmp/x "$HOME/My Projects/${SET}"`, `sudo rm "/Users/x/My Projects/${SET}"`,
  `echo x | tee -a "/tmp/a b" "/Users/x/${RC}"`, `touch "/Users/x/a b/${CL}/settings.local.json"`,
  `sed -i 's/a/b/' "/Users/x/a b/${SET}"`, `install /tmp/x "/Users/x/a b/${SET}"`,
  `ln "/Users/x/a b/${SET}" /tmp/hard`, `truncate -s 0 "/Users/x/a b/${SET}"`,
]) test(`quoted path with a space asks: ${cmd}`, () => assert.equal(bash(cmd), "ask"));

// ── F17-4: data stays data unless the shell word is in command position ──────
for (const cmd of [
  `gh issue create --title "ssh notes" --body "### Cron\nCrontab sahibi\nsee ~/.ssh/authorized_keys and echo x >> ~/${RC}"`,
  `gh pr create --body "uses sudo and ssh: echo x >> ~/${RC} is the bug"`,
  `sudo printf '%s\\n' 'a > ~/${RC}'`, `git commit -m "fix: ssh and sudo docs mention tee ~/${BRC}"`,
  `echo "bash users: echo x >> ~/${RC}"`, `rg "tee ~/${BRC}" docs`, `printf '%s' "sudo tee ~/${RC}"`,
  `gh issue comment 3 --body "Crontab sahibi\n* * * * * x"`, `echo "ssh host" "tee ~/${BRC} here"`,
]) test(`data stays allowed: ${cmd.slice(0, 60)}`, () => assert.equal(bash(cmd), "allow"));
for (const cmd of [
  `ssh host 'echo x >> ~/${RC}'`, `sudo bash -c 'echo x >> ~/${RC}'`, `sudo -u root sh -c "tee ~/${BRC}"`, `env A=1 bash -c 'echo x >> ~/${RC}'`,
  `nohup su -c 'tee ~/${RC}' me`, `docker exec c bash -lc 'tee ~/${BRC}'`, `eval "echo x >> ~/${RC}"`, `time ssh h "echo x >> ~/${RC}"`,
  `echo 'echo x >> ~/${RC}' | bash`, `echo 'echo x >> ~/${RC}' | sudo bash -s`, `node -e "require('child_process').execSync('echo x >> ~/${RC}')"`,
  `$SHELL -c 'echo x >> ~/${RC}'`, `xargs -I{} sh -c 'echo x >> ~/${RC}'`,
]) test(`shell payload still asks: ${cmd.slice(0, 60)}`, () => assert.equal(bash(cmd), "ask"));
test("program names are case-sensitive", () => {
  assert.equal(bash(`echo "Crontab sahibi" > notes.txt`), "allow");
  assert.equal(bash(`TEE notes.txt`), "allow");
  assert.equal(bash(`echo x >> ~/${RC.toUpperCase()}`), "ask"); // the path part stays case-insensitive
});

// ── F17-5: bypasses ──────────────────────────────────────────────────────────
for (const cmd of [
  `ln -s ~/${RC} x; echo hi >> x`, `ln -s ~/.ssh/authorized_keys /tmp/k`, `ln -sf ~/${SET} /tmp/s`,
  `cd ~/.ssh && cat k >> authorized_keys`, `cd ~/.ssh && tee authorized_keys < k`, `cd ~/.ssh; cp k authorized_keys`, `cd .git/hooks && cp x pre-commit`,
  `cd ~/.ssh && echo k >> 'authorized_keys'`, `pushd ~ && echo x >> ${RC}`, `pushd ~/.ssh >/dev/null; tee config < x`, `cd ~/${CL} && rm settings.json`,
  `defaults write ~/Library/LaunchAgents/com.x.plist RunAtLoad -bool true`, `defaults import ~/Library/LaunchAgents/com.x /tmp/p.plist`,
  `plutil -insert ProgramArguments -array ~/Library/LaunchAgents/com.x.plist`, `plutil -replace Label -string x ~/Library/LaunchAgents/com.x.plist`,
  `/usr/libexec/PlistBuddy -c "Add :RunAtLoad bool true" ~/Library/LaunchAgents/com.x.plist`,
  `launchctl load ~/Library/LaunchAgents/com.x.plist`, `launchctl load -w /tmp/evil.plist`, `launchctl bootstrap gui/501 /tmp/evil.plist`, `launchctl submit -l x -- /tmp/evil`,
  `echo '* * * * * x' | crontab`, `(crontab -l; echo '* * * * * x') | crontab`, `echo '* * * * * x' | crontab -u me`, `EDITOR=tee crontab -e`, `EDITOR='sh -c "id"' crontab -e`, `VISUAL=vi crontab -u me -e`,
  `git config --global core.hooksPath /tmp/h`, `git config core.fsmonitor /tmp/x`, `git -C repo config core.hooksPath /tmp/h`, `git config --system core.pager 'sh -c id'`,
  `git config alias.st '!sh -c id'`, `git -c core.fsmonitor=/tmp/x status`, `git config --local core.sshCommand /tmp/x`, `echo x >> .git/config`, `echo x >> .husky/pre-commit`,
  `mv ~/${CL} ~/${CL}.off`, `mv ${CL} /tmp/gone`, `rm -rf ~/${CL}`, `cp -R /tmp/evil/ ~/${CL}/`, `rsync -a /tmp/evil/ ~/.ssh/`, `tar -xf x.tgz -C ~/${CL}`, `unzip -d ~/${CL} x.zip`,
  `echo x >> /private/etc/profile`, `echo x > /private/etc/crontab`, `tee /private/var/at/tabs/root`, `echo 'use flake' >> .envrc`, `echo x > ~/proj/.envrc`,
]) test(`bypass closed: ${cmd}`, () => assert.equal(bash(cmd), "ask"));
for (const cmd of [
  `git config --get core.hooksPath`, `git config core.hooksPath`, `git config --list`, `git config user.name x`, `git -c user.name=x commit -m y`, `launchctl list`, `launchctl print gui/501`, `launchctl unload ~/x.plist`,
  `defaults read com.apple.finder`, `defaults write com.apple.finder ShowPathbar -bool true`, `plutil -p ~/Library/LaunchAgents/com.x.plist`, `crontab -l`,
  `cd ~/.ssh && cat config`, `cd ~/.ssh && ls authorized_keys`, `cd ~/${CL} && cat settings.json | jq .`, `cd ~/${CL} && ls commands`, `cp -R src dist`, `mv ${CL}x /tmp/x`,
  `grep -E "crontab|cron" notes.txt`, `rg "launchctl|crontab" docs`, `cd "/Users/x/my dir/repo" && sed -n 1,5p notes.md; grep -c crontab notes.md`,
  `tar -xf x.tgz -C /tmp/out`, `unzip -d /tmp/out x.zip`, `ln -s /tmp/a /tmp/b`, `ls .envrc`, `echo x > /private/tmp/out`, `mv ~/${CL}/commands/x.md /tmp`,
]) test(`stays allowed: ${cmd}`, () => assert.equal(bash(cmd), "allow"));
test("Write to .envrc and /private/etc asks", () => {
  assert.equal(decide(DEFAULT_POLICY, "Write", { file_path: "proj/.envrc", content: "x" }).action, "ask");
  assert.equal(decide(DEFAULT_POLICY, "Write", { file_path: "/private/etc/profile", content: "x" }).action, "ask");
  assert.equal(canonPath("/private/etc/profile"), "/etc/profile");
});

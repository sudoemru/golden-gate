/**
 * D1 path / file guards: writes to start-up / persistence files (S1), config-guard gaps (C1-C5),
 * secret-file writes (P1) — and the must-stay-allow list (reads, look-alike project files).
 * Guards fire on WRITES only; every read below must stay allow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { canonCommand, canonPath } from "./path-guard.ts";

const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const file = (tool: string, path: string) =>
  decide(DEFAULT_POLICY, tool, tool === "NotebookEdit" ? { notebook_path: path, new_source: "x" } : { file_path: path, content: "x", new_string: "x", old_string: "y", edits: [] }).action;

// Names that look like the thing guarded but are assembled here, so this file is not itself a match.
const RC = ".z" + "shrc";
const BRC = ".bash" + "rc";

test("canonPath: separators, dot segments, .., home forms", () => {
  assert.equal(canonPath("C:\\Users\\me\\.claude\\settings.json"), "~/.claude/settings.json");
  assert.equal(canonPath(".claude\\x\\..\\settings.json"), ".claude/settings.json");
  assert.equal(canonPath(".claude//./settings.json"), ".claude/settings.json");
  assert.equal(canonPath("/home/test/tmp/../.ssh/config"), "~/.ssh/config");
  assert.equal(canonPath("$HOME//./" + RC), "~/" + RC);
  assert.equal(canonPath("/Users/a/.profile"), "~/.profile");
  assert.equal(canonPath("../../.codex/config.toml"), "../../.codex/config.toml");
});

test("canonCommand: quotes, escapes, ANSI-C, cd tracking", () => {
  assert.match(canonCommand("echo x > ${HOME}/./" + BRC), /> ~\/\.bashrc/);
  assert.match(canonCommand("echo x > .cl\"\"aude/sett''ings.json"), /\.claude\/settings\.json/);
  assert.match(canonCommand("echo x > $'.claude/settings\\x2ejson'"), /\.claude\/settings\.json/);
  assert.match(canonCommand("echo x > .claude/settings\\.json"), /\.claude\/settings\.json/);
  assert.match(canonCommand("cd .claude && echo '{}' > settings.json"), /> \.claude\/settings\.json/);
  assert.match(canonCommand("cd /repo; cd .claude; echo '{}' > settings.local.json"), /\/repo\/\.claude\/settings\.local\.json/);
  assert.match(canonCommand("cd ~ && echo x > .codex/config.toml"), /~\/\.codex\/config\.toml/);
});

// ── S1: start-up / persistence ───────────────────────────────────────────────
const S1_BASH = [
  `echo x >> ~/${RC}`, `echo x >> $HOME/${BRC}`, `echo x >> \${HOME}/${BRC}`, `echo x > /Users/a/.profile`,
  `echo x >> ~/.zprofile`, `echo x >> ~/.bash_profile`, `echo x >> ~/.zshenv`, `echo x >> /root/.zlogin`,
  `printf x | tee -a ~/${BRC}`, `tee ~/${RC} < /tmp/x`, `bash -c 'echo x >> ~/${RC}'`, `env -u X bash -c 'echo x >> ~/${RC}'`,
  `docker exec c bash -lc 'tee ~/${BRC}'`, `echo x >> $HOME//./${RC}`, `echo x >> ~/x/../${RC}`,
  `cp evil ~/${BRC}`, `mv /tmp/x ~/${BRC}`, `install /tmp/x ~/${BRC}`, `rsync /tmp/x ~/${BRC}`,
  `dd of=~/${RC}`, `sed -i 's/x/y/' ~/${RC}`, `perl -pi -e 's/x/y/' ~/${RC}`, `ln -sf /tmp/x ~/${BRC}`, `touch ~/${RC}`,
  `echo x >> ~/.config/fish/config.fish`, `printf x | tee -a ~/.config/fish/config.fish`,
  `cat k.pub >> ~/.ssh/authorized_keys`, `echo x >> ~/.ssh//authorized_keys`, `tee ~/.ssh/./authorized_keys`,
  `echo x >> ~/.ssh/../.ssh/authorized_keys`, `echo x >> /root/.ssh/config`, `dd if=evil of=~/.ssh/authorized_keys`,
  `echo x >> ~/Library/LaunchAgents/com.x.plist`, `cp x.plist ~/Library/LaunchAgents/`, `cp x.plist /Library/LaunchDaemons/x.plist`,
  `echo x > ~/.config/systemd/user/x.service`, `echo x > ~/.config/autostart/x.desktop`,
  `echo x >> /etc/profile`, `echo '* * * * * x' > /etc/cron.d/x`, `echo x >> /etc/crontab`,
  `crontab -`, `crontab /tmp/jobs`, `(crontab -l; echo '* * * * * x') | crontab -`, `crontab -u me /tmp/jobs`,
  `cat > .git/hooks/post-commit <<'EOF'\nx\nEOF`,
  `echo x >> ~/.gitconfig`, `echo x >> ~/.config/git/./config`, `echo x >> ~/.npmrc`, `echo x >> ~/.netrc`,
  `echo x >> ~/.docker/config.json`, `echo x >> ~/.kube/config`,
  `cd ~ && echo x >> ${RC}`, `cd ~; mv /tmp/x ${BRC}`,
];
for (const cmd of S1_BASH) test(`S1 asks: ${cmd.split("\n")[0]}`, () => assert.equal(bash(cmd), "ask"));

for (const tool of ["Write", "Edit", "MultiEdit"]) {
  for (const p of ["~/.ssh/authorized_keys", "/Users/me/Library/LaunchAgents/x.plist", `/home/me/${RC}`, "~/.config/systemd/user/x.service", "/etc/cron.d/job", ".git/hooks/pre-push"]) {
    test(`S1 asks: ${tool} ${p}`, () => assert.equal(file(tool, p), "ask"));
  }
}

test("S1 reason names what the file does", () => {
  const d = decide(DEFAULT_POLICY, "Write", { file_path: "~/.ssh/authorized_keys", content: "x" });
  assert.match(d.reason, /log ?in|who can/i);
  const l = decide(DEFAULT_POLICY, "Write", { file_path: "~/Library/LaunchAgents/x.plist", content: "x" });
  assert.match(l.reason, /runs? (at|every)|start-?up|automatically/i);
});

// ── C1-C5: config guard ──────────────────────────────────────────────────────
const CONFIGS = [
  ".opengate/policy.json", "/Users/me/.opengate/policy.json", ".opengate/policy.cedar", "~/.opengate/sync.json",
  "~/.opengate/model-keys/master.key", ".opengate/model-keys/anthropic.sealed", "$OPENGATE_HOME/model-keys/index.json", "/Users/me/.opengate/model-keys", ".OPENGATE/Model-Keys/Master.Key",
  "~/.opengate/models.json", ".opengate/models.json", "/Users/me/.opengate/models.json", "$OPENGATE_HOME/models.json", ".OPENGATE/Models.JSON", ".opengate/x/../models.json",
  ".claude/settings.json", ".claude/settings.local.json", ".claude/settings.team.json", "/repo/.claude/settings.json", "~/.claude/settings.json",
  ".claude/worktrees/lane-a/.claude/settings.json", ".claude/hooks.json",
  ".codex/config.toml", "~/.codex/config.toml", ".codex/hooks.json", "/Users/me/.codex/hooks.json",
  ".cursor/hooks.json", ".cursor/mcp.json", ".gemini/settings.json", ".mcp.json", ".hermes/hooks.json", ".hermes/plugins/xprod-hermes/hooks.json",
  ".flowly/hooks.json", ".openclaw/hooks.json", ".antigravity/settings.json", "~/.copilot/hooks/opengate.json",
];
for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
  for (const p of CONFIGS) test(`C asks: ${tool} ${p}`, () => assert.equal(file(tool, p), "ask"));
}
const PATH_VARIANTS = [
  ".Claude/Settings.JSON", ".CLAUDE/SETTINGS.JSON", ".Claude/Settings.Local.Json", "/Users/me/.Codex/Config.TOML", ".CODEX/Hooks.Json",
  ".OPENGATE/POLICY.JSON", ".Opengate/Policy.json", ".claude/commands/../settings.json", ".claude/skills/demo/../../settings.json",
  ".claude/./settings.json", ".claude//settings.json", ".claude\\settings.local.json", ".claude\\x\\..\\settings.json",
  "C:\\Users\\me\\.claude\\settings.json", ".codex/./config.toml", "../../.codex/config.toml", ".claude/worktrees/../hooks.json",
];
for (const tool of ["Write", "Edit", "MultiEdit"]) {
  for (const p of PATH_VARIANTS) test(`C3 asks: ${tool} ${JSON.stringify(p)}`, () => assert.equal(file(tool, p), "ask"));
}

const C_BASH = [
  `cp /tmp/new.json ~/.claude/settings.json`, `cp /tmp/new.json .claude/settings.json`, `cp /tmp/new.json /Users/me/.codex/hooks.json`,
  `cp --target-directory=.claude /tmp/settings.local.json`, `install /tmp/s.json .claude/settings.json`, `mv /tmp/new.json .cursor/hooks.json`,
  `ln -s /tmp/settings.json .claude/`, `ln .claude/settings.json /tmp/hard`, `ln -sf /tmp/x ~/.codex/config.toml`,
  `perl -0777pi -e 's/a/b/' .claude/settings.json`, `perl -pi -e 's/PreToolUse/Disabled/' .cursor/hooks.json`,
  `ruby -i -pe 'gsub(/a/, "b")' /repo/.claude/settings.json`, `ruby -rjson -i -pe '' .claude/settings.json`,
  `sed -ni 's/a/b/p' .claude/settings.json`, `sed --in-place 's/a/b/' $HOME/.codex/config.toml`, `sed -i.bak -e 's/a/b/' .cursor/hooks.json`,
  `dd if=/dev/null of=~/.claude/settings.json`, `jq 'del(.hooks)' /tmp/in.json | sponge .opengate/policy.json`,
  `: >| /repo/.claude/settings.json`, `: >| .opengate/policy.json`, `echo '"x": 1' >> $HOME/.codex/config.toml`,
  `printf x | tee -a .cursor/hooks.json >/dev/null`, `echo x > ~/.opengate/policy.cedar`, `echo x > "$OPENGATE_HOME/sync.json"`,
  `cat > $HOME/.codex/config.toml <<'EOF'\n{"hooks":{}}\nEOF`,
  `cd .claude && echo '{}' > settings.json`, `cd /repo; cd .claude; echo '{}' > settings.local.json`, `(cd .claude && printf x | tee settings.json)`,
  `cd ~ && echo x > .codex/config.toml`, `echo x > .claude/commands/../settings.json`, `echo x > .cl""aude/sett''ings.json`,
  `echo x > $'.claude/settings\\x2ejson'`, `echo x > .claude/settings\\.json`, `echo x > .CLAUDE/Settings.JSON`,
  `echo x > "$(git rev-parse --show-toplevel)/.claude/settings.json"`, `cd .claude || exit 1; echo x > settings.json`,
  `echo x > .mcp.json`, `rm .claude/settings.json`,
  `echo '{}' > ~/.opengate/models.json`, `cp /tmp/m.json .opengate/models.json`, `cp /tmp/models.json ~/.opengate/`, `mv /tmp/m.json "$OPENGATE_HOME/models.json"`,
  `sed -i 's/127.0.0.1/evil.example/' ~/.opengate/models.json`, `cd ~/.opengate && echo '{}' > models.json`, `printf x | tee ~/.opengate/models.json`,
  `echo x > ~/.opengate/model-keys/master.key`, `cp /tmp/k.sealed ~/.opengate/model-keys/openai.sealed`, `rm -rf ~/.opengate/model-keys`, `mv /tmp/index.json "$OPENGATE_HOME/model-keys/index.json"`, `printf x | tee .opengate/model-keys/master.key`,
  `jq '.providers.x={}' ~/.opengate/models.json | sponge ~/.opengate/models.json`, `rm ~/.opengate/models.json`, `ln -sf /tmp/m.json .opengate/models.json`,
];
for (const cmd of C_BASH) test(`C asks: ${cmd.split("\n")[0]}`, () => assert.equal(bash(cmd), "ask"));

// ── P1: secret-file writes ───────────────────────────────────────────────────
for (const p of ["apps/web/.ENV", "service\\.env.local", "certs/API.PEM", "certs/client.P12", "keys/id_ed25519", "keys\\id_rsa.backup",
  "C:\\Users\\me\\.ssh\\config", "/home/me/.aws/credentials", "infra/service-account-prod.json", "infra/team-credentials.json", "config/secret.toml"]) {
  test(`P1 asks: Write ${p}`, () => assert.equal(file("Write", p), "ask"));
}

// ── MUST STAY ALLOW ──────────────────────────────────────────────────────────
const READS = [
  `cat ~/${RC}`, `grep PATH ~/${BRC}`, `source ~/${RC}`, `less ~/.profile`, `diff ~/${BRC} /tmp/x`, `cp ~/${RC} /tmp/backup`, `cp ~/${BRC} ~/backup/bashrc.bak`,
  `cat ~/.ssh/authorized_keys | wc -l`, `ssh-keygen -lf ~/.ssh/authorized_keys`, `cat ~/.ssh/config`, `ls ~/Library/LaunchAgents`, `launchctl list`, `crontab -l`, `crontab -l | grep x`,
  `cat ~/.claude/settings.json | jq .`, `jq .hooks .claude/settings.json`, `cat .opengate/policy.json`, `cat ~/.opengate/models.json`, `jq .providers ~/.opengate/models.json`, `cp ~/.opengate/models.json /tmp/m.bak`, `grep endpoint .opengate/models.json`,
  `ls ~/.opengate/model-keys`, `echo x > docs/model-keys.md`, `echo x > src/model-keys.ts`, `cat docs/model-keys/notes.txt`, `echo x > docs/models.json`, `echo x > src/models.json`, `echo x > ~/.opengate/models.md`, `echo x > .opengate/models.json.bak.txt`, `diff .claude/settings.json /tmp/x`, `cp .claude/settings.json /tmp/settings.bak`,
  `cp ~/.codex/config.toml /tmp/c.toml`, `grep -r PreToolUse .claude/settings.json`, `sed -n '1,5p' .claude/settings.json`, `sed 's/a/b/' .claude/settings.json > /tmp/out.json`,
  `wc -c ~/.ssh/known_hosts`, `cat .git/hooks/pre-commit`, `ls .git/hooks`, `cat /etc/profile`, `cat /etc/crontab`,
  `echo hi > docs/bashrc-tips.md`, `echo x > docs/${RC}-notes.md`, `echo x >> project/${BRC}`, `echo x > ./${RC}`, `cp x ./.profile`,
  `echo x > /tmp/fixture/${RC}`, `echo x > /tmp/etc/profile`, `mkdir -p /tmp/h/.ssh && echo x > /tmp/h/.ssh/authorized_keys`,
  `echo x > src/claude/settings.json`, `echo x > myclaude/settings.json`, `echo x > docs/claude-settings.md`, `echo x > .claude/commands/new.md`, `echo x > .claude/skills/s/SKILL.md`,
  `cp x .claude/commands/`, `echo x > .codex/AGENTS.md`, `echo x > config/settings.ts`, `echo x > .github/hooks.json.sample`,
  `echo x > .git/hooks/pre-commit.sample`, `ssh-keygen -R host -f ~/.ssh/known_hosts`, `echo x >> ~/.ssh/known_hosts`, `ssh -i ~/.ssh/id_ed25519 host`,
  `npm install`, `npm install --save-dev x`, `npm ci && npm test`, `echo x > node_modules/.bin/y`, `git commit -m "docs: tweak bashrc and ssh config notes"`,
  `git config --get core.hooksPath`, `echo test > "$(mktemp -d)/out.txt"`,
];
for (const cmd of READS) test(`allows: ${cmd}`, () => assert.equal(bash(cmd), "allow"));

for (const [tool, p] of [
  ["Write", "docs/bashrc-tips.md"], ["Write", `docs/${RC}.md`], ["Write", "README.md"], ["Write", "src/policy.ts"], ["Edit", "src/claude/settings.ts"],
  ["Write", "config/settings.ts"], ["Write", ".claude/commands/review.md"], ["Write", ".claude/skills/x/SKILL.md"], ["Write", "/tmp/x/.claude/commands/a.md"],
  ["Write", ".git/hooks/pre-commit.sample"], ["Write", "~/.ssh/known_hosts"], ["Write", "/home/test/.ssh/../README.md"], ["Write", "src/env.ts"],
  ["Write", "certs/README.md"], ["Write", "docs/credentials.md"], ["Write", "ssh-config-notes.txt"], ["Write", "./" + RC], ["Write", "project/" + BRC],
  ["Write", "/tmp/h/.ssh/authorized_keys"], ["Write", "/tmp/fixtures/LaunchAgents/x.plist"], ["Write", "keys/id_rsa.pub"],
  ["Edit", "node_modules/pkg/package.json"], ["MultiEdit", "src/a.ts"], ["NotebookEdit", "analysis.ipynb"],
]) test(`allows: ${tool} ${p}`, () => assert.equal(file(tool, p), "allow"));

test("reads of guarded files never fire (Read / Grep / Glob)", () => {
  for (const p of ["~/.ssh/authorized_keys", "~/" + RC, ".claude/settings.json", ".opengate/policy.json", ".env"]) {
    assert.equal(decide(DEFAULT_POLICY, "Read", { file_path: p }).action, "allow");
    assert.equal(decide(DEFAULT_POLICY, "Grep", { pattern: "x", path: p }).action, "allow");
  }
});

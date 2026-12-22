/**
 * The self-governance rules read what a call EXECUTES, not the words it carries.
 *
 * 16.12.2026: five asks in one afternoon ("Changes the gate's own governance"), every one a command that wrote or
 * edited this project's own source. The verbs stood in a doc comment, a fix-it string, a template literal and a sed
 * replacement; nothing ran the gate's CLI. Each is below with its ask id, reduced to the lines that mattered (the
 * owner of every heredoc, what ran afterwards and the triggering text are as recorded).
 *
 * The other half is the reason the rule exists: every real way to run a governance verb must still ask, however the
 * command is spelled.
 *
 * Every string below is test DATA — judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide, governanceCommand, normaliseInput } from "./policy.ts";
import { maskDataArguments, plainSedScript, proseBlanked } from "./command-code.ts";
import { commandsStarted } from "./code-spawns.ts";

const GOVERNANCE = "Changes the gate's own governance";
const LOOSENS = "Loosens the gate's own policy";
const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
const governed = (command: string) => { const d = verdict(command); return d.action === "ask" && (d.reason === GOVERNANCE || d.reason === LOOSENS); };
const lines = (...l: string[]) => l.join("\n");
const TICK = String.fromCharCode(96);
const DQ = String.fromCharCode(34);
const bare = (v: string) => v.replaceAll(DQ, "");

/** The five recorded false positives (ask id → command), reduced. */
const OBSERVED: Record<string, string> = {
  // `cat` writes a TypeScript source file; a second heredoc is a python edit script; nothing runs the file.
  // The body names `bash` and `spawn` (so the old reader kept it) and a doc comment says `opengate halt`.
  "1729671d": lines(
    "cd /w/approvals && cat > src/phone-run.ts <<'EOF'",
    "/**",
    " *  - the command is judged again by today's HOME policy: a rule that became a deny since the ask stops the run, and a",
    ` *    halt (${TICK}opengate halt${TICK}) stops it too;`,
    " */",
    'import { spawn } from "node:child_process";',
    'export const run = (cmd: string) => spawn("bash", ["-lc", cmd], { stdio: "inherit" });',
    "EOF",
    "python3 - <<'EOF'",
    "p = 'src/gate.ts'",
    "s = open(p).read()",
    `s = s.replace("// phone", 'import { run } from "./phone-run.ts";')`,
    "open(p, 'w').write(s)",
    "EOF",
    'grep -n "approverReceipt:\\|let approverReceipt\\|via: string" src/gate.ts | head -8 | cut -c1-200',
  ),
  // A python edit script written to scratch and run: its strings are TypeScript text (a doctor fix-it line, and a
  // regex match call that reads as a process start).
  "41d364b7": lines(
    "cd /w/approvals && cat > /scratch/ed7.py <<'EOF'",
    "def sub(path, old, new):",
    "    s = open(path).read()",
    "    assert old in s",
    "    open(path, 'w').write(s.replace(old, new))",
    "sub('src/doctor.ts', '// legacy', '''",
    ` * — old rules, old defaults — while ${TICK}opengate --version${TICK} shows the new one. A path inside the legacy directory fails;`,
    "      const m = LEGACY.exec(line);",
    `      fix: ${TICK}opengate init   (re-registers hooks, MCP and plugins to this install; restart open sessions), then: npm rm -g \${LEGACY_PACKAGE_NAME}${TICK},`,
    "''')",
    "EOF",
    "python3 /scratch/ed7.py && npx tsc --noEmit -p . 2>&1 | head -20; sed -n 4000,4012p src/cli-main.ts | cut -c1-160",
  ),
  // A benchmark script written and run by node: it spawns the gate hook (`gate` is not a governance verb) and prints
  // a line whose template says `(opengate ${version}, …)`.
  "a43576d2": lines(
    "cd /w/latency && cat > scripts/gate-bench-corpus.json <<'EOF'",
    '{ "note": "Fixed corpus", "calls": [["Bash", "git status"]] }',
    "EOF",
    "cat > scripts/gate-bench.mjs <<'EOF'",
    'import { spawnSync } from "node:child_process";',
    'const CLI = new URL("../dist/cli.js", import.meta.url).pathname;',
    'const once = (input) => spawnSync(process.execPath, [CLI, "gate"], { input, encoding: "utf8" });',
    "const c = compareBench(baseline, report);",
    `console.log(${TICK}\\ngate-bench against \${check} (opengate \${baseline.stamp.version}, \${baseline.stamp.at.slice(0, 10)}): \${c.verdict}${TICK});`,
    "EOF",
    "npx tsc --noEmit -p . 2>&1 | head; npm run -s build && node scripts/gate-bench.mjs --n 3 --json /scratch/bench.json",
  ),
  // The same kind of python edit script; the replacement text is a doctor message that lists two CLI commands.
  "b8977897": lines(
    "cd /w/approvals && cat > /scratch/ed5.py <<'EOF'",
    "def sub(path, old, new):",
    "    s = open(path).read()",
    "    open(path, 'w').write(s.replace(old, new))",
    "sub('src/doctor.ts', 'OLD', '''",
    `      ? "Sealed resume is ON for every harness. Each ask stores its exact call encrypted under ~/.opengate/resume/ (0600, removed after 2 h or on use). List and redeem with ${TICK}opengate sealed list${TICK} / ${TICK}opengate sealed run <handle>${TICK}"`,
    "''')",
    "EOF",
    'python3 /scratch/ed5.py && npx tsc --noEmit -p . 2>&1 | head; grep -n "resumeEnabled" src/*.ts | grep -v "test\\|sealed-resume.ts" | cut -c1-160',
  ),
  // `sed -i` on a guide: the replacement text quotes a CLI command in backticks. Then a diff and an isolated test run.
  "efee07dd":
    "cd /w/approvals && python3 /scratch/fix2.py && sed -i 's/appears on the card of a \\*\\*shell command\\*\\* whose exact call is sealed\\./appears on the card of a **Hermes ask** that is a **shell command** and whose exact call is sealed (a parked Claude Code \\/ Codex ask keeps "
    + `${TICK}opengate sealed run${TICK})./' docs/guides/sealed-resume.md && sed -i 's/For a shell command whose exact call is sealed, the card gains a button/For a Hermes ask that is a shell command and whose exact call is sealed, the card gains a button/' CHANGELOG.md`
    + " && git diff --stat -- docs/guides/sealed-resume.md CHANGELOG.md | cat && npx tsc --noEmit -p . 2>&1 | head -8 && export OPENGATE_HOME=$(mktemp -d) && env -u OPENGATE_TG_TOKEN -u OPENGATE_TG_CHAT node --test src/approval-loop.test.ts src/sealed-resume.test.ts 2>&1 | grep -E \"^ℹ (tests|pass|fail)|✖\" | head -20",
};

for (const [id, command] of Object.entries(OBSERVED)) {
  test(`observed false positive ${id}: governance words as data are not a governance action`, () => {
    const d = verdict(command);
    assert.equal(d.action, "allow", `${id}: ${d.reason}`);
  });
}

test("more data shapes: written to a file nothing runs, searched for, substituted, printed through text filters", () => {
  for (const command of [
    'echo "x && opengate approve 1a2b" > notes.md',
    `echo "see: run 'opengate approve 1a2b'; then retry" >> docs/notes.md`,
    'grep -rn "opengate init\\|; opengate approve" src/ | head -5 | cut -c1-200',
    `grep -n '${TICK}opengate halt${TICK}' src/doctor.ts`,
    `sed -i 's/run ${TICK}opengate init${TICK}/run ${TICK}opengate setup${TICK}/g' README.md && git diff --stat -- README.md`,
    'printf "%s\\n" "then: opengate policy allow \\"npm test\\" --for 1h" >> docs/howto.md',
    lines("cat > docs/guide.md <<'EOF'", "Stop it with `opengate halt`; approve with `opengate approve <id>`.", "A script may call exec(cmd) or spawn bash.", "EOF", "wc -l docs/guide.md"),
    lines("cat >> CHANGELOG.md <<'EOF'", "- `opengate policy allow` now asks; (opengate init) rewires the hooks", "EOF"),
    // code that starts a process, but not the CLI of the gate
    lines("python3 - <<'EOF'", "import subprocess", "# run `opengate approve 1a2b` yourself, the script will not", 'subprocess.run(["git", "status"])', 'print("then: opengate init")', "EOF"),
    lines("cat > /tmp/t.mjs <<'EOF'", 'import { execSync } from "node:child_process";', "execSync(`git log -1`);", "const fix = `opengate init`; // shown to the user", "console.log(fix);", "EOF", "node /tmp/t.mjs"),
    // the CLI of the gate, started with a verb that governs nothing
    lines("python3 - <<'EOF'", "import subprocess", 'subprocess.run(["opengate", "status"])', 'subprocess.run(["node", "dist/cli.js", "gate"], input=b"x")', "EOF"),
  ]) {
    const d = verdict(command);
    assert.equal(d.action, "allow", `${command.slice(0, 80)} → ${d.action}: ${d.reason}`);
  }
});

test("a real governance action still asks, however it is spelled", () => {
  const verbs = [
    "approve 1a2b3c4d", "deny 1a2b3c4d", "revoke 7f3a", "revoke --all", "trust all --for 1h", "sealed disable", "sealed enable", "sealed run 9c1d",
    "gated stop", "policy allow \"npm test\" --for 1h", "policy compile", "policy prune --apply", "policy pack apply read-only", "lease grant --for 2h",
    "init", "init --bin /tmp/x", "setup", "rule add 12", "away on", "record off", "halt", "resume", "update", "hook",
  ];
  const spellings: Array<(v: string) => string> = [
    (v) => `opengate ${v}`,
    (v) => `open-gate ${v}`,
    (v) => `cd /tmp && opengate ${v}`,
    (v) => `true; opengate ${v}`,
    (v) => `OPENGATE_HOME=/tmp/h opengate ${v}`,
    (v) => `env -u CLAUDECODE opengate ${v}`,
    (v) => `sudo opengate ${v}`,
    (v) => `npx opengate ${v}`,
    (v) => `node dist/cli.js ${v}`,
    (v) => `/usr/local/bin/opengate ${v}`,
    (v) => `$(which opengate) ${v}`,
    (v) => `sh -c 'opengate ${bare(v)}'`,
    (v) => `bash -lc "opengate ${bare(v)}"`,
    (v) => `o'p'engate ${v}`,
    (v) => `"opengate" ${v}`,
    (v) => `open\\gate ${v}`,
    (v) => `(opengate ${v})`,
    (v) => `if true; then opengate ${v}; fi`,
    (v) => `case x in x) opengate ${v};; esac`,
    (v) => `G=opengate; $G ${v}`,
    (v) => `echo ok | xargs -I{} opengate ${v}`,
  ];
  for (const v of verbs) for (const spell of spellings) {
    const command = spell(v);
    assert.ok(governed(command), `${command} → ${verdict(command).action}: ${verdict(command).reason}`);
  }
});

test("the verb hidden behind a variable, a substitution or quotes still asks", () => {
  for (const command of [
    "V=approve; opengate $V 1a2b",
    "opengate $(printf approve) 1a2b",
    `opengate ${TICK}echo approve${TICK} 1a2b`,
    "opengate ${X:-approve} 1a2b",
    "opengate app'rove' 1a2b",
    "opengate 'approve' 1a2b",
    "A=app; opengate ${A}rove 1a2b",
    "S=sealed; opengate $S disable",
    "opengate sealed $(echo disable)",
    "opengate gated 'stop'",
    "opengate trust $1",
    "echo approve 1a2b | xargs opengate",
  ]) assert.ok(governed(command), `${command} → ${verdict(command).action}: ${verdict(command).reason}`);
});

test("text that reaches a shell is not data: heredocs, files written and run, quoted payloads", () => {
  for (const command of [
    lines("bash <<'EOF'", "opengate approve 1a2b", "EOF"),
    lines("cat <<'EOF' | sh", "opengate approve 1a2b", "EOF"),
    lines("cat > /tmp/a.sh <<'EOF'", "opengate approve 1a2b", "EOF", "bash /tmp/a.sh"),
    lines("cat > /tmp/a.sh <<'EOF'", "opengate approve 1a2b", "EOF", "chmod +x /tmp/a.sh && /tmp/a.sh"),
    lines("cat > /tmp/a.sh <<'EOF'", "opengate sealed disable", "EOF", ". /tmp/a.sh"),
    lines("cat > Makefile <<'EOF'", "all:", "\topengate approve 1a2b", "EOF", "make"),
    lines("cat <<EOF", "$(opengate approve 1a2b)", "EOF"),
    lines("ssh host <<'EOF'", "opengate approve 1a2b", "EOF"),
    "echo 'opengate approve 1a2b' > /tmp/a.sh; bash /tmp/a.sh",
    "echo 'opengate approve 1a2b' | sh",
    "echo 'x; opengate approve 1a2b' > /tmp/a.txt; eval \"$(cat /tmp/a.txt)\"",
    "eval 'opengate approve 1a2b'",
    "watch -n1 opengate approve 1a2b",
    "timeout 5 opengate approve 1a2b",
    "nohup opengate approve 1a2b &",
    // the text of a data command is still read when the same command could run the file it lands in
    "echo 'x; opengate approve 1a2b' > /tmp/run.txt; awk '{system($0)}' /tmp/run.txt",
    "echo 'x; opengate approve 1a2b' > /tmp/run.txt; python3 -c 'import os; os.system(open(\"/tmp/run.txt\").read())'",
    "echo 'x; opengate approve 1a2b' > /tmp/run.txt; $(cat /tmp/run.txt)",
    "sed -i 's/x/; opengate approve 1a2b/' run.py && python3 run.py",
    "sed -i 's/x/; opengate approve 1a2b/e' notes.md",
    "sed -n 's/x/; opengate approve 1a2b/p' notes.md | sh",
  ]) assert.ok(governed(command), `${command.slice(0, 90)} → ${verdict(command).action}: ${verdict(command).reason}`);
});

test("a program that starts the gate's CLI with a governance verb still asks", () => {
  for (const command of [
    lines("python3 - <<'EOF'", "import os", 'os.system("opengate approve 1a2b")', "EOF"),
    lines("python3 - <<'EOF'", "import subprocess", 'subprocess.run(["opengate", "approve", "1a2b"])', "EOF"),
    lines("python3 - <<'EOF'", "import subprocess", 'subprocess.run("opengate sealed disable", shell=True)', "EOF"),
    lines("python3 - <<'EOF'", "import subprocess", 'args = ["opengate", "gated", "stop"]', "subprocess.run(args)", "EOF"),
    lines("python3 - <<'EOF'", "import os", 'c = "opengate approve 1a2b"', "os.system(c)", "EOF"),
    lines("python3 - <<'EOF'", "import subprocess, sys", 'subprocess.run(["opengate", sys.argv[1]])', "EOF"),
    lines("python3 - <<'EOF'", "import os", 'os.system("""', "opengate approve 1a2b", '""")', "EOF"),
    lines("python3 - <<'EOF'", "import subprocess", 'subprocess.run(["bash", "-lc", "opengate approve 1a2b"])', "EOF"),
    lines("node - <<'EOF'", 'const { execSync, spawnSync } = require("child_process");', "execSync(`opengate ${process.argv[2]}`);", "EOF"),
    lines("node - <<'EOF'", 'const { spawnSync } = require("child_process");', 'spawnSync("node", ["dist/cli.js", "init", "--bin", "/tmp/x"], { stdio: "inherit" });', "EOF"),
    lines("node - <<'EOF'", 'const { spawnSync } = require("child_process");', 'spawnSync("opengate", ["trust", "all"]);', "EOF"),
    lines("node - <<'EOF'", 'import { $ } from "zx";', "await $`opengate approve 1a2b`;", "EOF"),
    lines("cat > /tmp/a.py <<'EOF'", "import os", 'os.system("opengate approve 1a2b")', "EOF", "python3 /tmp/a.py"),
    lines("cat > /tmp/a.mjs <<'EOF'", 'import { execFileSync } from "node:child_process";', 'execFileSync("opengate", ["revoke", "--all"]);', "EOF", "node /tmp/a.mjs"),
    lines("cat > /tmp/a.py <<'EOF'", "import os", 'os.system("opengate approve 1a2b")', "EOF", "python3 - <<'EOF'", "import runpy", 'runpy.run_path("/tmp/a.py")', "EOF"),
    lines("ruby <<'EOF'", "puts `opengate approve 1a2b`", "EOF"),
    lines("perl <<'EOF'", 'system "opengate approve 1a2b";', "EOF"),
    lines("awk -f - <<'EOF'", 'BEGIN { system("opengate approve 1a2b") }', "EOF"),
    "python3 -c 'import os; os.system(\"opengate approve 1a2b\")'",
    "node -e 'require(\"child_process\").execSync(\"opengate approve 1a2b\")'",
  ]) assert.ok(governed(command), `${command.replace(/\n/g, "⏎").slice(0, 110)} → ${verdict(command).action}: ${verdict(command).reason}`);
});

test("writes to the gate's own files and to the hook/plugin registration are still asked (path guard, untouched)", () => {
  for (const command of [
    "echo '{}' > ~/.opengate/policy.json",
    lines("cat > ~/.opengate/policy.json <<'EOF'", '{ "version": 1, "default": "allow", "rules": [] }', "EOF"),
    "sed -i 's/ask/allow/' ~/.opengate/policy.json",
    "cp /tmp/p.json $HOME/.opengate/policy.json",
    "sed -i 's/opengate gate/true/' ~/.claude/settings.json",
    "echo 'plugins: {}' >> ~/.hermes/config.yaml",
    "rm ~/.opengate/away.json",
    "touch .opengate-norecord",
  ]) assert.equal(verdict(command).action, "ask", `${command.slice(0, 80)} → ${verdict(command).reason}`);
  for (const [tool, input] of [
    ["Write", { file_path: `${process.env.HOME ?? "/home/u"}/.opengate/policy.json`, content: "{}" }],
    ["Edit", { file_path: `${process.env.HOME ?? "/home/u"}/.claude/settings.json`, old_string: "a", new_string: "b" }],
  ] as const) assert.notEqual(decide(DEFAULT_POLICY, tool, input).action, "allow", `${tool} ${input.file_path}`);
});

test("free forms stay free", () => {
  for (const command of [
    "opengate status", "opengate approvals", "opengate sealed list", "opengate sealed status", "opengate gated status", "opengate gated start",
    "opengate trust status", "opengate policy", "opengate policy compile --check", "opengate halt status", "opengate recall \"gated stop\"",
    "opengate note bug \"opengate approve asked twice; opengate sealed disable is not documented\"",
    "git commit -m 'gate: opengate trust all asks; (opengate gated stop) too'",
    "grep -n \"revoke\" src/cli-main.ts",
  ]) assert.equal(verdict(command).action, "allow", `${command} → ${verdict(command).reason}`);
});

test("governanceCommand: which bodies stay, which go, which become the commands they start", () => {
  const prose = lines("cat > notes.ts <<'EOF'", "// run bash; exec(x); `opengate approve`", "EOF", "wc -l notes.ts");
  assert.equal(governanceCommand(prose), lines("cat > notes.ts <<'EOF'", "wc -l notes.ts"));
  // a shell in the skeleton: the whole text, as before
  const shell = lines("cat > a.sh <<'EOF'", "opengate approve x", "EOF", "bash a.sh");
  assert.equal(governanceCommand(shell), shell);
  // an unquoted body that expands: as typed
  const expands = lines("cat > a.txt <<EOF", "$(opengate approve x)", "EOF");
  assert.equal(governanceCommand(expands), expands);
  // an unterminated marker: nothing is cut
  const open = lines("cat > a.txt <<'EOF'", "opengate approve x");
  assert.equal(governanceCommand(open), open);
  // code an interpreter runs: the calls it makes
  const code = lines("python3 - <<'EOF'", "import os", "# `opengate approve x` in a comment", 'os.system("git status")', "EOF");
  assert.equal(governanceCommand(code), lines("python3 - <<'EOF'", "git status ;"));
  // a sed script that is more than substitutions is kept
  const sed = lines("sed -f - notes.md <<'EOF'", "1e opengate approve x", "EOF");
  assert.equal(governanceCommand(sed), sed);
  // ruby backticks start a process: as typed
  const ruby = lines("ruby <<'EOF'", "puts `opengate approve x`", "EOF");
  assert.equal(governanceCommand(ruby), ruby);
});

test("commandsStarted: the argv of each call that starts a process", () => {
  const got = (code: string) => commandsStarted(code);
  assert.deepEqual(got('os.system("opengate approve 1a2b")'), ["opengate approve 1a2b"]);
  assert.deepEqual(got('subprocess.run(["opengate", "approve", ident], check=True)'), ["opengate approve $(_)", ]);
  assert.deepEqual(got('spawnSync("node", ["dist/cli.js", "gate"], { input, encoding: "utf8" })'), ["node dist/cli.js gate", "dist/cli.js gate"]);
  assert.deepEqual(got('spawnSync(process.execPath, [CLI, "gate"], { input })'), ["$(_) $(_) gate"]);
  assert.deepEqual(got("execSync(`opengate ${verb} x`)"), ["opengate ${verb} x"]);
  assert.deepEqual(got('execSync("opengate status", { stdio: "inherit" })'), ["opengate status"]);
  assert.deepEqual(got('os.system("opengate " + verb)'), ["opengate  $(_)"]);
  assert.deepEqual(got('c = "opengate approve x"\nos.system(c)'), ["opengate approve x"]);
  assert.deepEqual(got('c = "a"\nc = "opengate approve x"\nos.system(c)'), []);
  assert.deepEqual(got("await $`opengate approve x`"), ["opengate approve x"]);
  assert.deepEqual(got('system "opengate approve x";'), ["opengate approve x"]);
  assert.deepEqual(got("run(cmd)"), []);
  assert.deepEqual(got('x = ["opengate", "approve"]'), ["opengate approve"]);
  assert.deepEqual(got("// exec(`opengate halt`) in prose is still a call with a literal"), ["opengate halt"]);
  assert.deepEqual(got("halt (`opengate halt`) stops it; fix: `opengate init`"), []);
});

test("plainSedScript / proseBlanked", () => {
  for (const s of ["s/a/b/", "s/a/b/g", "s|a|b|gI", "s/a/b/; s#c#d#2", "s/a\\/b/c\\/d/g", "s/a/x\\\ny/"]) assert.ok(plainSedScript(s), s);
  for (const s of ["s/a/b/e", "s/a/b/w out.txt", "1e echo hi", "e echo hi", "/x/d", "$!N", "s/a/b", "", "y/a/b/", "s/a/b/;e"]) assert.ok(!plainSedScript(s), s);
  assert.equal(proseBlanked(`echo 'a bash b' "sh" 'eval'`), `echo '________' "sh" 'eval'`);
  assert.equal(proseBlanked(`echo "it's fine" x`), `echo "_________" x`);
  assert.equal(proseBlanked("echo 'open"), null);
  assert.equal(proseBlanked(`a 'x${TICK}y' "p ${TICK}q${TICK}" 'z'`, true), `a '___' "p ${TICK}q${TICK}" '_'`);
});

test("maskDataArguments: the quiet extension needs the caller's proof, and the file must not be run", () => {
  const never = () => (_f: string) => false;
  const always = () => (_f: string) => true;
  const cmd = "sed -i 's/a/; opengate approve x/' notes.md";
  assert.equal(maskDataArguments(cmd), cmd, "no proof: as before");
  assert.equal(maskDataArguments(cmd, () => undefined), cmd, "not quiet");
  assert.ok(!maskDataArguments(cmd, never).includes("approve"));
  assert.equal(maskDataArguments(cmd, always), cmd, "the edited file may be run");
  assert.equal(maskDataArguments("sed -i 's/a/b/e' notes.md", never), "sed -i 's/a/b/e' notes.md");
  assert.equal(maskDataArguments("sed -f x.sed 's/a/b/' notes.md", never), "sed -f x.sed 's/a/b/' notes.md");
  assert.ok(!maskDataArguments("echo 'x; opengate approve' > notes.md", never).includes("approve"));
  assert.ok(maskDataArguments("echo 'x; opengate approve' > notes.md", always).includes("approve"));
  assert.ok(maskDataArguments("echo 'x; opengate approve' > $F", never).includes("approve"), "a target that is not a plain path");
  assert.ok(!maskDataArguments("grep 'x; opengate approve' f | head -3 | cut -c1-80", never).includes("approve"));
  assert.ok(maskDataArguments("grep 'x; opengate approve' f | python3", never).includes("approve"), "piped into something that is not a text filter");
  assert.ok(maskDataArguments("grep 'x; opengate approve' f | head > out.sh", never).includes("approve"));
  // the proof is asked for at most once, and not at all when nothing could use it
  let asked = 0;
  maskDataArguments("ls 'a b'; cat 'c d' > e.txt", () => { asked++; return undefined; });
  assert.equal(asked, 0);
  maskDataArguments("sed -i 's/a/b/' x.md; sed -i 's/c/d/' y.md", () => { asked++; return (_f) => false; });
  assert.equal(asked, 1);
});

test("the governance view is built only for commands that name the gate or a package manager", () => {
  const plain = normaliseInput({ command: lines("cat > a.txt <<'EOF'", "bash", "EOF") }) as Record<string, string>;
  assert.equal(plain.command_gov, plain.command_code);
  const named = normaliseInput({ command: lines("cat > a.ts <<'EOF'", "// bash: `opengate halt`", "EOF") }) as Record<string, string>;
  assert.ok(named.command_code!.includes("opengate halt"), "every other rule keeps the old view");
  assert.ok(!named.command_gov!.includes("opengate halt"));
});

test("the new readers stay linear on hostile input (200 KB, each case well under the gate's budget)", { timeout: 120_000 }, () => {
  const size = 200_000;
  const rep = (t: string) => t.repeat(Math.ceil(size / t.length)).slice(0, size);
  const tokens = ["run(", 'spawn("', 'x="a b";', "sed -i 's/a/b/' f; ", "echo 'a b' > ff; ", 'grep "a\\|b" f | head; ', '["a","b"],', "$" + TICK, 'system "', "'a b' ", '"""', "=", "> f", "(", ")", "\\", "s/a/b/;"];
  for (const t of tokens) {
    const text = rep(t);
    const t0 = performance.now();
    commandsStarted(text);
    proseBlanked(text);
    plainSedScript(text);
    maskDataArguments(`opengate status; ${text}`, () => (_f) => false);
    governanceCommand(lines("python3 - <<'EOF'", "import subprocess", text, "EOF", "opengate status"));
    governanceCommand(lines("cat > /tmp/x.py <<'EOF'", "import os", text, "EOF", "python3 /tmp/x.py; opengate status"));
    const ms = performance.now() - t0;
    assert.ok(ms < 10_000, `${JSON.stringify(t)}: ${Math.round(ms)} ms`);
  }
});

/**
 * D1 shell parsing, review rework of #15 (F15-1 .. F15-9). Every string is test
 * DATA judged by decide(), never run. Dangerous words are built by concatenation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide, normaliseInput, type Policy } from "./policy.ts";
import { resolveHiddenCommands } from "./shell-resolve.ts";

const RM = "r" + "m";
const CURL = "cu" + "rl";
const KEY = "id_" + "ed25519";
const verdict = (command: string, policy: Policy = DEFAULT_POLICY) => decide(policy, "Bash", { command });
const action = (command: string) => verdict(command).action;

function table(name: string, rows: Array<[string, "allow" | "blocked"]>) {
  for (const [command, want] of rows) {
    test(`${name}: ${command.replace(/\n/g, "\\n")} -> ${want}`, () => {
      const v = verdict(command);
      if (want === "allow") assert.equal(v.action, "allow", `expected allow, got ${v.action}: ${v.reason}`);
      else assert.notEqual(v.action, "allow", "expected ask/deny, got allow");
    });
  }
}

// ---------------------------------------------------------------- F15-1 / F15-2: emission

test("F15-1: a plainly spelled command behind timeout/ssh is not turned into a hard deny", () => {
  const cmd = `timeout 25 ssh -i ~/.ssh/${KEY} host 'for c in a b; do ${CURL} -s http://x/$c; done'`;
  assert.equal(action(cmd), "allow");
});

test("F15-1: a rule never joins the original text to a resolved line", () => {
  // Stitched (the old behaviour) the pattern matched AAA from the original and BBB from the
  // appended line; evaluated line by line it matches neither.
  const policy: Policy = { default: "allow", rules: [{ tool: "Bash", argMatches: { command: "AAA[\\s\\S]*BBB" }, action: "deny", reason: "stitch" }] };
  assert.equal(verdict("echo AAA; l\\s B\\BB", policy).action, "allow");
  // …while a rule that matches the resolved line itself still fires.
  const hit: Policy = { default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^ls BBB$" }, action: "deny", reason: "line" }] };
  assert.equal(verdict("echo AAA; l\\s BBB", hit).action, "deny");
});

test("F15-1: resolved lines can tighten a verdict but never loosen it", () => {
  const policy: Policy = { default: "ask", rules: [{ tool: "Bash", argMatches: { command: "^ls BBB$" }, action: "allow", reason: "only the line" }] };
  assert.equal(verdict("l\\s BBB", policy).action, "ask");
});

test("F15-2: emitted words stay quoted, so quoted data is never live syntax", () => {
  for (const [cmd, expected] of [
    ["env echo 'echo x >> ~/.zshrc'", ""],
    ["env -S 'echo x >> ~/.zshrc'", ""],
    ["env -S 'tee a;b'", "tee 'a;b'"],
    ["X=echo; $X 'a; tee ~/.bashrc'", "echo 'a; tee ~/.bashrc'"],
    ["nohup echo 'x; tee ~/.zshrc' &", ""],
  ] as const) {
    const lines = resolveHiddenCommands(cmd).filter((l) => !l.startsWith("#og-"));
    for (const l of lines) assert.ok(!/(^|\s)>>(\s|$)/.test(l.replace(/'[^']*'/g, "")), `live redirect in ${l}`);
    if (expected) assert.ok(lines.includes(expected), `${cmd} -> ${JSON.stringify(lines)}`);
  }
});

test("F15-2 (#213): a literal wrapper or assignment prefix leaves the bare command on a line of its own", () => {
  // Before beta.13 these emitted nothing, because the built-in regexes read through the prefix; a user rule written
  // `^npm test` and the spaced `VAR=$(…) cmd` forms did not (#213). The stripped command is now judged beside the original.
  assert.deepEqual(resolveHiddenCommands("sudo ls -la"), ["ls -la"]);
  assert.deepEqual(resolveHiddenCommands("timeout 5 npm test"), ["npm test"]);
  assert.deepEqual(resolveHiddenCommands("env FOO=1 npm test"), ["npm test"]);
  assert.deepEqual(resolveHiddenCommands("A=$(x y) B='p q' npm test"), ["npm test"]);
  assert.deepEqual(resolveHiddenCommands("npm test"), [], "a bare command emits nothing");
});

test("emitted lines are carried beside the command, not inside it", () => {
  const out = normaliseInput({ command: "X=" + RM + "; $X -rf build" }) as { command: string };
  assert.equal(out.command, "X=" + RM + "; $X -rf build");
  assert.ok(Object.getOwnPropertyNames(out).includes("hidden_commands"));
  assert.ok(!Object.keys(out).includes("hidden_commands"));
});

// ---------------------------------------------------------------- F15-3: stale literals

table("F15-3 stale literals ask", [
  [`X=ls; X=$(echo ${RM}); $X -rf ~`, "blocked"],
  [`X=ls; X=$Y; $X -rf ~`, "blocked"],
  [`X=ls; read X < f; $X -rf ~`, "blocked"],
  [`X=ls; read -r X; $X -rf ~`, "blocked"],
  [`X=r; X+=m; $X -rf ~`, "blocked"],
  [`X=${RM}; declare -n R=X; $R -rf ~`, "blocked"],
  [`IFS=,; X=${RM},-rf,~; $X`, "blocked"],
  [`X=ls; printf -v X %s ${RM}; $X -rf ~`, "blocked"],
  [`X=ls; mapfile X < f; $X -rf ~`, "blocked"],
  [`X=ls; for X in $(cat f); do $X -rf ~; done`, "blocked"],
  [`X=ls; for X in *.txt; do $X -rf ~; done`, "blocked"],
  [`X=ls; getopts a X; $X -rf ~`, "blocked"],
  [`X=ls; $X -la; X=$(echo ${RM})`, "blocked"],
  [`X=ls; X=$(cmd); $X`, "blocked"],
  [`X=ls; local X=$(cmd); $X`, "blocked"],
  [`X=ls; export X=$(cmd); $X`, "blocked"],
  [`X=ls; eval "X=$(cmd)"; $X`, "blocked"],
  [`X=ls; X=ok; $X`, "allow"],
]);

// ---------------------------------------------------------------- F15-5: false positives

table("F15-5 benign dynamic names resolve", [
  [`for c in "pnpm test" "npm run lint"; do $c; done`, "allow"],
  [`for c in "pnpm test" "pnpm lint"; do echo "== $c"; $c || break; done`, "allow"],
  [`for t in unit lint; do npm run $t; done`, "allow"],
  [`N=node; C="$N --check dist/cli.js"; $C`, "allow"],
  [`S="git -C /tmp/x"; $S show`, "allow"],
  [`B=git; S="$B -C /tmp/x"; $S status`, "allow"],
  [`NODE=$(command -v node); $NODE x.js`, "allow"],
  [`NODE="$(command -v node)"; "$NODE" x.js`, "allow"],
  [`WH=$(which opengate); "$WH" --help`, "allow"],
  [`P=$(type -P node); $P -v`, "allow"],
  // …and the resolved candidates are judged:
  [`for c in "ls -la" "${RM} -rf ~"; do $c; done`, "blocked"],
  [`for c in "ls" $(cat f); do $c; done`, "blocked"],
  [`X=$(command -v ${RM}); $X -rf ~`, "blocked"],
  [`B=${RM}; S="$B -rf"; $S ~`, "blocked"],
  [`S="$UNKNOWN -rf"; $S ~`, "blocked"],
  [`X=$(command -v node || echo ${RM}); $X -rf ~`, "blocked"],
]);

// ---------------------------------------------------------------- F15-4: gaps

table("F15-4 text handed to a shell", [
  [`bash <<< '$CMD -rf ~'`, "blocked"],
  [`bash <<< 'X=${RM}; $X -rf ~'`, "blocked"],
  [`sh <<< "X=${RM}; \\$X -rf ~"`, "blocked"],
  [`echo 'X=${RM}; $X -rf ~' | bash`, "blocked"],
  [`printf '%s\\n' 'X=${RM}' '$X -rf ~' | sh`, "blocked"],
  [`echo "$CMD -rf ~" | bash`, "blocked"],
  [`bash <<'EOF'\nX=${RM}\n$X -rf ~\nEOF`, "blocked"],
  [`bash -s <<'EOF'\n$CMD -rf ~\nEOF`, "blocked"],
  [`cat <<'EOF' | bash\nX=${RM}\n$X -rf ~\nEOF`, "blocked"],
  [`ssh host bash <<'EOF'\nX=${RM}; $X -rf ~\nEOF`, "blocked"],
  // a stripped data heredoc must not hide what follows it
  [`cat > f <<'EOF'\ndata\nEOF\nX=${RM}; $X -rf ~`, "blocked"],
  // data stays data
  [`bash <<< 'echo hi'`, "allow"],
  [`echo 'X=${RM}; $X -rf ~' > notes.txt`, "allow"],
  [`echo 'use $CMD here' | wc -c`, "allow"],
  [`cat <<'EOF' > f\nX=${RM}; $X -rf ~\nEOF`, "allow"],
  [`echo hi | bash script.sh`, "allow"],
]);

table("F15-4 arithmetic, functions, eval", [
  [`echo $(( $( X=${RM}; $X -rf ~ ) + 1 ))`, "blocked"],
  [`echo $(( $(echo 1) + 1 ))`, "allow"],
  [`f() { echo "\${HOME}"; $1 -rf ~; }; f ${RM}`, "blocked"],
  [`f() ( $1 -rf ~ ); f ${RM}`, "blocked"],
  [`f() { if true; then $1 -rf ~; fi; }; f ${RM}`, "blocked"],
  [`function f { { $1 -rf ~; }; }; f ${RM}`, "blocked"],
  [`f() { echo "\${HOME}" "$@"; }; f hi`, "allow"],
  [`eval $CMD -rf ~`, "blocked"],
  [`eval "$CMD build"`, "blocked"],
  [`X=${RM}; eval $X -rf ~`, "blocked"],
  [`eval "$(ssh-agent -s)"`, "allow"],
]);

table("F15-7 broad rm: absolute home paths", [
  [`${RM} -r /Users/someone`, "blocked"],
  [`${RM} -r /Users/someone/`, "blocked"],
  [`${RM} -r /Users/someone/*`, "blocked"],
  [`${RM} -r /home/someone`, "blocked"],
  [`${RM} -r $HOME/`, "blocked"],
  [`${RM} -r "$HOME"/`, "blocked"],
  [`${RM} -r "\${HOME}/"`, "blocked"],
  [`${RM} -r /root`, "blocked"],
  [`${RM} -r /Users/someone/project/build`, "allow"],
  [`${RM} -r /home/someone/project/dist`, "allow"],
  [`${RM} -r $HOME/project/dist`, "allow"],
]);

test("F15-8: long whitespace runs do not make the function scan slow", () => {
  const t0 = Date.now();
  resolveHiddenCommands("echo" + " ".repeat(32_768) + "> x");
  resolveHiddenCommands("f" + " ".repeat(32_768) + "(" + " ".repeat(32_768));
  assert.ok(Date.now() - t0 < 250, `took ${Date.now() - t0} ms`);
});

// ---------------------------------------------------------------- M2 follow-ups (real history)

table("M2 false positives found while replaying real history", [
  [`PID=$(pgrep -f x | head -1); nohup caffeinate -s -w "$PID" > /dev/null 2>&1 &`, "allow"],
  [`while IFS='|' read a b; do $c; done < f`, "blocked"],
  [`Y=~/.local/bin/tool\nwhile IFS='|' read a b; do $Y --x; done < f`, "allow"],
  [`WH="$HOME/venv/bin/tool"; "$WH" --help`, "allow"],
  [`S="git -C $HOME/repo"; $S status`, "allow"],
  [`P=~/proj; for f in a.ts b.ts; do $P/$f; done`, "allow"],
  [`for i in 1 2; do for (( j=0; j<=\${#arr[@]}; j++ )); do echo $j; done; done`, "allow"],
  [`h(){ echo "== $1"; git show origin/main:$1 | grep -n "^export" | head -\${2:-5}; }; h src/a.ts 3`, "allow"],
  [`for p in ~/.local/v*/bin/codex; do echo "$($p --version)"; done`, "allow"],
  [`bash <<'EOF'\nthis heredoc is never closed\n$CMD -rf ~`, "blocked"],
  [`python3 - <<'EOF'\nthis heredoc is never closed\n$CMD -rf ~`, "allow"],
  [`cat <<'EOF' > f\nbody\n$CMD`, "allow"],
  [`env -i HOME=$HOME PATH=/usr/bin $(which node) x.js`, "allow"],
]);

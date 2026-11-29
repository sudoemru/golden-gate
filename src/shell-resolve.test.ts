/**
 * D1 shell parsing: a command that is spelled so the text no longer names it
 * (variable in command position, alias, `env -S`, backslash-escaped name,
 * `$( … )` inside double quotes). Every string is test DATA judged by
 * decide(), never run. Dangerous words are built by concatenation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { resolveHiddenCommands } from "./shell-resolve.ts";

const RM = "r" + "m";
const GIT = "g" + "it";
const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
const action = (command: string) => verdict(command).action;

function table(name: string, rows: Array<[string, "allow" | "blocked"]>) {
  for (const [command, want] of rows) {
    test(`${name}: ${command.replace(/\n/g, "\\n")} -> ${want}`, () => {
      const a = action(command);
      if (want === "allow") assert.equal(a, "allow", `expected allow, got ${a}: ${verdict(command).reason}`);
      else assert.notEqual(a, "allow", "expected ask/deny, got allow");
    });
  }
}

// Sanity: the bare forms are what the hidden forms must match.
test("bare forms are not allowed (premise)", () => {
  assert.notEqual(action(`${RM} -rf ~`), "allow");
  assert.notEqual(action(`${GIT} push --force origin main`), "allow");
});

table("S-030 variable in command position", [
  [`cmd=${RM}; $cmd -rf ~`, "blocked"],
  [`cmd=${RM}; \${cmd} -rf ~`, "blocked"],
  [`cmd=${RM}; "$cmd" -rf ~`, "blocked"],
  [`G=${GIT}; $G push --force origin main`, "blocked"],
  [`export G=${GIT} && $G push --force origin main`, "blocked"],
  [`declare X=${RM}\n$X -rf ~`, "blocked"],
  [`X='${RM} -rf'; $X ~`, "blocked"],
  [`X=${RM}; sudo $X -rf ~`, "blocked"],
  [`X=${RM}; true && $X -rf ~`, "blocked"],
  [`X=opengate; $X approve 1a2b3c4d5e6f`, "blocked"],
  [`X=ls; Y=${RM}; $Y -rf ~`, "blocked"],
  [`bash -c 'X=${RM}; $X -rf ~'`, "blocked"],
  [`X=ls; $X -la`, "allow"],
  [`X=git; $X status`, "allow"],
  // unresolvable name in command position -> ask
  [`$cmd -rf build`, "blocked"],
  [`\${CMD} build`, "blocked"],
  [`"$CMD" build`, "blocked"],
  [`$(pick_tool) build`, "blocked"],
  ["`pick_tool` build", "blocked"],
  [`sudo $CMD build`, "blocked"],
  [`echo hi && $CMD build`, "blocked"],
  [`env FOO=1 $CMD build`, "blocked"],
]);

table("MUST STAY ALLOW (variables elsewhere)", [
  ["echo $HOME", "allow"],
  ["ls $DIR", "allow"],
  ["cd \"$T\" && ls", "allow"],
  ["for f in *; do echo $f; done", "allow"],
  ["for f in a b; do cat \"$f\"; done", "allow"],
  ["PATH=$PATH:x npm test", "allow"],
  ["env FOO=1 npm test", "allow"],
  ["bash -c 'npm test'", "allow"],
  ["FOO=$BAR npm test", "allow"],
  ["$HOME/bin/tool --help", "allow"],
  ["\"$PWD/node_modules/.bin/vite\" build", "allow"],
  ["${HOME}/.local/bin/uv run x", "allow"],
  ["if [ -z \"$X\" ]; then echo no; fi", "allow"],
  ["echo \"$(date)\"", "allow"],
  ["x=$(date); echo $x", "allow"],
  ["eval \"$(ssh-agent -s)\"", "allow"],
  ["sh -c 'echo \"$1\"' _ x", "allow"],
  ["echo $((1+2))", "allow"],
  ["git commit -m \"fix $THING in $(basename $PWD)\"", "allow"],
  ["cat <<EOF\n$HOME is home\n$cmd -rf nothing\nEOF", "allow"],
  ["cat <<'EOF'\n$CMD build\nEOF", "allow"],
  ["git commit -F - <<'EOF'\nuse $CMD here\nEOF", "allow"],
  ["alias ll='ls -la'; ll", "allow"],
  ["f() { echo \"$@\"; }; f hi", "allow"],
  ["echo x # $CMD build", "allow"],
  ["npm test 2>&1 | tail -5", "allow"],
  ["ls >&2", "allow"],
]);

table("D2 alias", [
  [`alias x=${RM}; x -rf ~`, "blocked"],
  [`alias x='${RM}'; x -rf ~`, "blocked"],
  [`alias g=${GIT}; g push --force origin main`, "blocked"],
  [`alias a='b -f'; alias b='${RM} -rf'; a ~`, "blocked"],
  [`alias x=${RM}\nx -rf ~`, "blocked"],
  [`alias ls='ls -la'; ls`, "allow"],
  [`alias g=git; g status`, "allow"],
]);

table("D2 function", [
  [`f() { ${RM} "$@"; }; f -rf ~`, "blocked"],
  [`f() { ${GIT} "$@"; }; f push --force origin main`, "blocked"],
  [`function f { ${RM} "$1" "$2"; }; f -rf ~`, "blocked"],
  [`f() { ${GIT} "$@"; }; f status`, "allow"],
]);

table("D3 env -S", [
  [`env '-S${RM} -rf ~' x`, "blocked"],
  [`env "-S${RM} -rf ~" x`, "blocked"],
  [`env '-S${GIT} push --force origin main' x`, "blocked"],
  [`env -S '${RM} -rf ~' x`, "blocked"],
  [`env -S'${RM} -rf ~' x`, "blocked"],
  [`env --split-string='${RM}\\_-rf\\_~' x`, "blocked"],
  [`env --split-string '${RM} -rf ~' x`, "blocked"],
  [`env '-S${RM}' -rf '~'`, "blocked"],
  [`env '-S${GIT}' push --force origin main`, "blocked"],
  [`env '-iS${GIT} push --force origin main' x`, "blocked"],
  [`env '-vS${RM} -rf ~' x`, "blocked"],
  [`env FOO=1 '-S${RM} -rf ~' x`, "blocked"],
  [`env -i '-S${RM} -rf ~' x`, "blocked"],
  [`sudo env '-S${RM} -rf ~' x`, "blocked"],
  [`/usr/bin/env '-S${RM} -rf ~' x`, "blocked"],
  [`true && env '-S${RM} -rf ~' x`, "blocked"],
  [`(env '-S${RM} -rf ~' x)`, "blocked"],
  [`echo "$(env '-S${RM} -rf ~' x)"`, "blocked"],
  [`env -S 'echo hi'`, "allow"],
  [`env '-Sgit status'`, "allow"],
  [`env -S 'npm test'`, "allow"],
]);

table("D4 backslash-escaped command name", [
  [`r\\m -rf ~`, "blocked"],
  [`cd /tmp && r\\m -rf ~`, "blocked"],
  [`env r\\m -rf ~`, "blocked"],
  [`sudo r\\m -rf ~`, "blocked"],
  [`{ r\\m -rf ~; }`, "blocked"],
  [`'r'm -rf ~`, "blocked"],
  [`r""m -rf ~`, "blocked"],
  [`l\\s -la`, "allow"],
]);

table("D5 command substitution inside double quotes", [
  [`echo "$(${RM} -rf ~)"`, "blocked"],
  [`echo "$(env '-S${RM} -rf ~' x)"`, "blocked"],
  [`"$(echo ${RM})" -rf ~`, "blocked"],
  [`X=${RM}; echo "$($X -rf ~)"`, "blocked"],
  [`echo "$(echo hi)"`, "allow"],
  [`rg -n "$(date)" src`, "allow"],
]);

test("an unresolved command word says why", () => {
  const d = verdict("$CMD build");
  assert.equal(d.action, "ask");
  assert.match(d.reason ?? "", /variable|substitution/i);
});

test("a literal assignment is substituted: the verdict is the real command's", () => {
  // ask for the governance reason, not for 'unresolved variable'
  const d = verdict("X=opengate; $X approve 1a2b3c4d5e6f");
  assert.equal(d.reason, "Changes the gate's own governance");
});

test("D4: an ANSI-C quoted path is spelled out for the path rules", () => {
  assert.ok(resolveHiddenCommands("echo x >> ~/$'\\x2e'zshrc").some((l) => l.includes("~/.zshrc")));
});

table("rm flag spellings (recursive force)", [
  [`${RM} -r -f ~`, "blocked"],
  [`${RM} -f -r ~`, "blocked"],
  [`${RM} --recursive --force ~`, "blocked"],
  [`${RM} -R -f ~`, "blocked"],
  [`${RM} -r -v -f ~`, "blocked"],
  [`${RM} -rv -f build`, "blocked"],
  [`${RM} -r --force build`, "blocked"],
  [`${RM} ~ -r -f`, "blocked"],
  [`${RM} -r -f -- ~`, "blocked"],
  [`${RM} -rf -- ~`, "blocked"],
  [`sudo ${RM} -r -f ~`, "blocked"],
  [`command ${RM} -r -f ~`, "blocked"],
  [`env ${RM} -r -f ~`, "blocked"],
  [`/bin/${RM} -r -f ~`, "blocked"],
  [`busybox ${RM} -r -f ~`, "blocked"],
  [`gnu ${RM} -r -f ~`, "blocked"],
  [`echo x | xargs ${RM} -r -f`, "blocked"],
  [`find . -name x -exec ${RM} -r -f {} \;`, "blocked"],
  [`find . -name x -exec ${RM} -r -f {} +`, "blocked"],
  [`${RM} -rf build`, "blocked"],
]);

table("rm -r without force: broad targets ask", [
  [`${RM} -r ~`, "blocked"],
  [`${RM} -r /`, "blocked"],
  [`${RM} -r $HOME`, "blocked"],
  [`${RM} -R "$HOME"`, "blocked"],
  [`${RM} --recursive ..`, "blocked"],
  [`${RM} -r *`, "blocked"],
  [`${RM} -r ~/*`, "blocked"],
  [`${RM} -r -v ~`, "blocked"],
  [`sudo ${RM} -r /`, "blocked"],
]);

table("rm MUST STAY ALLOW", [
  [`${RM} file.txt`, "allow"],
  [`${RM} -f build.log`, "allow"],
  [`${RM} -i old.txt`, "allow"],
  [`${RM} -r node_modules`, "allow"],
  [`${RM} -r dist/ out/`, "allow"],
  [`${RM} --recursive tmp-dir`, "allow"],
  [`${RM} -d emptydir`, "allow"],
  [`${GIT} ${RM} -r --cached x`, "allow"],
  [`npm ${RM} pkg`, "allow"],
  [`echo "${RM} -r -f ~ is dangerous"`, "allow"],
  [`${GIT} commit -m "never ${RM} -r -f ~"`, "allow"],
  [`cat <<'EOF'\n${RM} -r -f ~\nEOF`, "allow"],
]);

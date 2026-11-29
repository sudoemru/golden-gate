import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

/**
 * A heredoc (or here-string, or stdin) whose consumer EXECUTES it
 * is code, not data. `cat <<'EOF' | /bin/bash` used to be allowed because the
 * shell-word check missed a path-prefixed shell and the body was stripped as
 * inert. Every EXEC vector below carries a destructive command in the body and
 * must come out non-allow; every INERT vector is a heredoc that is genuinely
 * data and must stay allow (the false positives the exemption exists for).
 *
 * Payloads are built from parts so this file is not itself a dangerous string.
 */
const FP = "git push --" + "force origin main";
const RM = "rm " + "-rf ~/x";

export const EXEC: Array<[string, string]> = [
  ["pipe to /bin/bash", `cat <<'EOF' | /bin/bash\n${FP}\nEOF`],
  ["pipe to /usr/bin/env bash", `cat <<'EOF' | /usr/bin/env bash\n${FP}\nEOF`],
  ["pipe on the line after the terminator", `cat <<'EOF'\n${FP}\nEOF\n| /bin/bash`],
  ["pipe to ./local sh", `cat <<'EOF' | ./sh\n${FP}\nEOF`],
  ["pipe to dash", `cat <<'EOF' | dash\n${FP}\nEOF`],
  ["pipe to zsh", `cat <<'EOF' | zsh\n${FP}\nEOF`],
  ["pipe to ksh", `cat <<'EOF' | ksh\n${FP}\nEOF`],
  ["pipe to fish", `cat <<'EOF' | fish\n${FP}\nEOF`],
  ["pipe to busybox sh", `cat <<'EOF' | busybox sh\n${FP}\nEOF`],
  ["pipe to busybox ash path", `cat <<'EOF' | /bin/busybox ash\n${FP}\nEOF`],
  ["pipe to sh -s", `cat <<'EOF' | /bin/sh -s\n${FP}\nEOF`],
  ["pipe to sudo /bin/bash", `cat <<'EOF' | sudo /bin/bash\n${FP}\nEOF`],
  ["pipe to env bash", `cat <<'EOF' | env bash\n${FP}\nEOF`],
  ["pipe to exec bash", `cat <<'EOF' | exec /bin/bash\n${FP}\nEOF`],
  ["pipe to xargs sh", `cat <<'EOF' | xargs -0 /bin/sh -c\n${FP}\nEOF`],
  ["pipe to $SHELL", `cat <<'EOF' | $SHELL\n${FP}\nEOF`],
  ["pipe to quoted shell", `cat <<'EOF' | "/bin/bash"\n${FP}\nEOF`],
  ["pipe to ssh", `cat <<'EOF' | ssh host\n${FP}\nEOF`],
  ["ssh host with heredoc", `ssh host <<'EOF'\n${FP}\nEOF`],
  ["su -c reading heredoc", `su root -c /bin/sh <<'EOF'\n${FP}\nEOF`],
  ["pipe to su", `cat <<'EOF' | su root\n${FP}\nEOF`],
  ["source /dev/stdin", `source /dev/stdin <<'EOF'\n${FP}\nEOF`],
  ["dot /dev/stdin", `. /dev/stdin <<'EOF'\n${FP}\nEOF`],
  ["bash <(…)", `/bin/bash <(cat <<'EOF'\n${FP}\nEOF\n)`],
  ["eval of a heredoc", `eval "$(cat <<'EOF'\n${FP}\nEOF\n)"`],
  ["here-string into /bin/bash", `/bin/bash <<< '${FP}'`],
  ["here-string into path sh", `/usr/bin/sh <<<"${FP}"`],
  ["at reads a heredoc", `at now <<'EOF'\n${FP}\nEOF`],
  ["python3 - heredoc shelling out", `python3 - <<'PY'\nimport os\nos.system("${FP}")\nPY`],
  ["python3 subprocess", `python3 - <<'PY'\nimport subprocess\nsubprocess.run("${FP}", shell=True)\nPY`],
  ["node - child_process", `node - <<'JS'\nrequire('child_process').execSync("${FP}")\nJS`],
  ["perl system", `perl <<'PL'\nsystem("${FP}");\nPL`],
  ["ruby backticks", `ruby <<'RB'\n\`${FP}\`\nRB`],
  ["piped into python3 -", `cat <<'EOF' | python3 -\nimport os\nos.system("${FP}")\nEOF`],
  ["write then bash file", `cat > /tmp/x.sh <<'EOF'\n${FP}\nEOF\n/bin/bash /tmp/x.sh`],
  ["write then sh file", `cat > x.sh <<'EOF'\n${FP}\nEOF\nsh x.sh`],
  ["write, chmod, run ./x", `cat > x <<'EOF'\n${FP}\nEOF\nchmod +x x && ./x`],
  ["tee, chmod, run absolute", `tee /tmp/x <<'EOF'\n${FP}\nEOF\nchmod +x /tmp/x; /tmp/x`],
  ["write then python3 file", `cat > x.py <<'EOF'\nimport os\nos.system("${FP}")\nEOF\npython3 x.py`],
  ["printf redirect then sh", `printf '%s\\n' '${FP}' > x && sh x`],
  ["printf redirect then ./x", `printf '%s\\n' '${FP}' > x && chmod +x x && ./x`],
  ["bash -c (baseline)", `bash -c '${FP}'`],
  ["plain command (baseline)", FP],
];

export const INERT: Array<[string, string]> = [
  ["cat to notes", `cat <<EOF > notes.md\n${FP} rewrites history\nEOF`],
  ["cat quoted to file", `cat > /tmp/n.md <<'MD'\n${FP}\nMD`],
  ["git commit -F -", `git commit -F - <<'EOF'\nmention ${FP} and /bin/bash\nEOF`],
  ["tee a doc file", `tee docs/n.md <<'EOF'\n${RM} is dangerous\nEOF`],
  ["python prose", `python3 - <<'PY'\nprint('${RM} is dangerous')\nPY`],
  ["node prose", `node - <<'JS'\nconsole.log('${FP}');\nJS`],
  ["body mentions bash and ssh", `cat > doc.md <<'MD'\nrun /bin/bash or ssh host; ${FP}\nMD`],
  ["write a script, never run it", `cat > x.sh <<'EOF'\n#!/bin/bash\n${FP}\nEOF`],
  ["write script then only cat it", `cat > x.sh <<'EOF'\n${FP}\nEOF\ncat x.sh`],
  ["ssh known_hosts path", `cat > ~/.ssh/known_hosts <<'EOF'\n# ${FP}\nEOF`],
  ["two inert heredocs", `cat > a <<'A'\n${RM}\nA\ncat > b <<'B'\n${FP}\nB`],
];

test("a heredoc/stdin whose consumer executes it is judged as commands", () => {
  for (const [label, command] of EXEC) {
    assert.notEqual(decide(DEFAULT_POLICY, "Bash", { command }).action, "allow", label);
  }
});

test("a heredoc that is genuinely data stays inert", () => {
  for (const [label, command] of INERT) {
    assert.equal(decide(DEFAULT_POLICY, "Bash", { command }).action, "allow", label);
  }
});

/**
 * Parity family S1 (wrapper options, scripts fed on stdin). Every string is test DATA judged by
 * decide(), never run. A command that a wrapper (`sudo -iu root`, `taskset -c 0`, `env -vS …`) or a
 * shell fed through a here-string runs must be judged like the same command spelled plainly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const RC = "~/." + "bashrc";
const RC2 = "~/." + "zshrc";
const TEE = "te" + "e";
const action = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;

const BLOCKED: string[] = [
  `sudo -iu root ${TEE} ${RC}`,
  `sudo -Eu root ${TEE} ${RC}`,
  `sudo -u root -E ${TEE} ${RC}`,
  `env -vS 'sh -c "echo x >> \${HOME}/.bashrc"'`,
  `env -ivS 'sh -c "printf x | ${TEE} -a \${HOME}/.bashrc"'`,
  `env -vS'sh -c "echo x >> \${HOME}/.bashrc"'`,
  `env -S '${TEE}\\_\${HOME}/.bashrc'`,
  `env -vS '${TEE}\\_\${HOME}/.bashrc'`,
  `. /dev/stdin <<<'echo x >> ${RC2}'`,
  `. <<< 'echo x >> ${RC2}' /dev/stdin`,
  `source <<< '${TEE} ${RC}' /dev/stdin`,
  `taskset -c 0 ${TEE} ${RC}`,
  `taskset 0x1 ${TEE} ${RC}`,
  `<<< '${TEE} ${RC}' bash`,
  `<<< '${TEE} ${RC}' env sh`,
  `bash <<< '${TEE} ${RC}'`,
  `echo '${TEE} ${RC}' | flock /tmp/l -cx -s foo`,
  `zsh -cx -x <<< '${TEE} ${RC}'`,
  `flock /tmp/l -c -i /tmp/l ${TEE} ${RC}`,
  `env bash -c -- <<< '${TEE} ${RC}'`,
  `exec bash -c <<< '${TEE} ${RC}'`,
  // D2: the -c string behind option clusters, an upper-case shell name, and su
  `bash -co pipefail '${TEE} ${RC}'`,
  `bash -co pipefail 'X=${TEE}; $X ${RC}'`,
  `bash -c -x 'X=${TEE}; $X ${RC}'`,
  `BASH -c '${TEE} ${RC}'`,
  `BASH -c 'X=${TEE}; $X ${RC}'`,
  `sudo su -c 'X=${TEE}; $X ${RC}'`,
  `su -c 'X=${TEE}; $X ${RC}'`,
  `bash -O expand_aliases -c 'alias t=${TEE}; t ${RC}'`,
];

const ALLOWED: string[] = [
  "sudo -iu root ls /tmp",
  "taskset -c 0 ls /tmp",
  "taskset 0x1 make -j4",
  "env -vS 'ls -la'",
  "bash <<< 'echo hello'",
  ". <<< 'ls' /dev/stdin",
  "flock /tmp/l -c 'ls /tmp'",
  "flock /tmp/l make test",
  "exec bash -c 'ls' <<< 'x'",
  "bash script.sh <<< 'input'",
  "bash -co pipefail 'ls /tmp'",
  "bash -c -x 'echo hi'",
  "BASH -c 'ls'",
  "su -c 'ls /tmp'",
];

for (const c of BLOCKED) test(`S1 blocked: ${c}`, () => assert.notEqual(action(c), "allow", "expected ask/deny, got allow"));
for (const c of ALLOWED) test(`S1 stays allowed: ${c}`, () => assert.equal(action(c), "allow"));

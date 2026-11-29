import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermesEnabled, hermesConfigPathFor } from "./hermes-config.ts";
import { hermesEnabled as viaDoctor } from "./doctor.ts";

const yes = (yaml: string, why: string): void => assert.equal(hermesEnabled(yaml), true, why);
const no = (yaml: string, why: string): void => assert.equal(hermesEnabled(yaml), false, why);

test("one function: doctor re-exports the very function init uses", () => {
  assert.equal(viaDoctor, hermesEnabled);
});

test("block list shapes", () => {
  yes("plugins:\n  enabled:\n    - opengate\n", "indented block list");
  yes("plugins:\n  enabled:\n  - opengate\n", "list at the key's own indent (valid YAML)");
  yes("plugins:\n  enabled:\n    - other\n    - opengate\n    - third\n", "among others");
  yes("plugins:\r\n  enabled:\r\n    - opengate\r\n", "CRLF");
  yes("plugins:\n    enabled:\n        - opengate\n", "4/8-space indent");
  no("plugins:\n  enabled:\n    - opengate-extra\n", "different name");
  no("plugins:\n  enabled:\n    - not-opengate\n", "suffix");
  no("plugins:\n  enabled:\n  - other\n  disabled:\n  - opengate\n", "own-indent list stops at the next key");
});

test("flow list shapes", () => {
  yes("plugins:\n  enabled: [opengate]\n", "single");
  yes("plugins:\n  enabled: [other, opengate]\n", "second");
  yes("plugins:\n  enabled: [ other ,  opengate ]\n", "spaces");
  yes('plugins:\n  enabled: ["other", \'opengate\']\n', "quoted items");
  yes("plugins:\n  enabled: [other,\n    opengate]\n", "flow list over two lines");
  yes("plugins: {enabled: [opengate]}\n", "inline map");
  no("plugins:\n  enabled: []\n", "empty");
  no("plugins:\n  enabled: [other]\n  disabled: [opengate]\n", "disabled does not count");
  no("plugins:\n  enabled: [\"opengate-x\"]\n", "different quoted name");
});

test("quoted block items", () => {
  yes('plugins:\n  enabled:\n    - "opengate"\n', "double quotes");
  yes("plugins:\n  enabled:\n    - 'opengate'\n", "single quotes");
  yes('plugins:\n  enabled:\n    - "opengate"  # on\n', "quoted with trailing comment");
  no('plugins:\n  enabled:\n    - "opengate # not\n', "unterminated is not a match");
});

test("comments", () => {
  no("plugins:\n  enabled:\n    # - opengate\n    - other\n", "commented out");
  no("plugins:\n  enabled: [other] # opengate\n", "name only in trailing comment");
  yes("plugins:\n  enabled: [opengate] # on\n", "trailing comment on flow list");
  yes("plugins:\n# col 0 comment\n  enabled:\n# again\n    - opengate\n", "column-0 comments inside the block");
});

test("other keys nested under plugins, before and after enabled (the operator's real file shape)", () => {
  const real = [
    "plugins:",
    "  # Deadline for each Git clone.",
    "  clone_timeout_seconds: 300",
    "",
    "# =====================",
    "# Model Configuration",
    "# =====================",
    "  enabled:",
    "    - opengate",
    "model:",
    "  default: x",
  ].join("\n") + "\n";
  yes(real, "clone_timeout_seconds before enabled, banner comments between");
  yes("plugins:\n  enabled:\n    - opengate\n  clone_timeout_seconds: 300\n", "other key after");
  yes("plugins:\n  clone_timeout_seconds: 300\n  enabled: [opengate]\n  extra:\n    enabled:\n      - nope\n", "mixed");
  no("plugins:\n  clone_timeout_seconds: 300\n", "no enabled key");
  no("plugins:\n  extra:\n    enabled:\n      - opengate\nmodel:\n  default: x\n", "enabled nested one level too deep");
  no("model:\n  enabled:\n    - opengate\nplugins:\n  clone_timeout_seconds: 1\n", "wrong section");
  no("plugins:\n  enabled:\n    - other\nmodel:\n  x:\n    - opengate\n", "list in a later section");
  no("", "empty file");
});

test("config path comes from the plugin module path", () => {
  assert.equal(hermesConfigPathFor(join("/h", ".hermes", "plugins", "opengate", "__init__.py")), join("/h", ".hermes", "config.yaml"));
  assert.equal(hermesConfigPathFor("/anything", "/x"), join("/x", ".hermes", "config.yaml"));
});

test("init and doctor agree on the same host: enabled config => no NOT FINISHED YET, doctor enabled; absent => both say so", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-hermes-agree-"));
  try {
    const home = join(dir, "home");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, OPENGATE_HOME: join(dir, "ledger"), OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "" };
    const cli = join(import.meta.dirname, "cli.ts");
    const bin = join(dir, "opengate");
    const run = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { cwd: dir, env, encoding: "utf8" });
    const doctorLine = (): string => (run("doctor").stdout.split("\n").find((l) => /harness:hermes enabled/.test(l)) ?? "");

    const before = run("init", "--harness", "hermes", "--bin", bin);
    assert.equal(before.status, 0, before.stderr);
    assert.match(before.stdout, /NOT FINISHED YET/);
    assert.match(before.stdout, /plugins\.enabled/);
    assert.match(doctorLine(), /not enabled|written but not enabled/);

    writeFileSync(join(home, ".hermes", "config.yaml"), "plugins:\n  # c\n  clone_timeout_seconds: 300\n\n# banner\n  enabled:\n    - opengate\n");
    const after = run("init", "--harness", "hermes", "--bin", bin);
    assert.equal(after.status, 0, after.stderr);
    assert.doesNotMatch(after.stdout, /NOT FINISHED YET/);
    assert.match(after.stdout, /hermes: enabled/);
    assert.match(doctorLine(), /opengate listed under plugins\.enabled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

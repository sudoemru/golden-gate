import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route } from "./panel.ts";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

/**
 * `opengate secret …` end to end, through the real CLI process — but never
 * against the real login keychain. A tiny POSIX-sh stand-in for macOS's
 * `security(1)` sits first on PATH, backed by a tab-separated file in this
 * test's own temp dir, so `vault.ts`'s real `execFileSync("security", …)`
 * path runs for real without touching the operator's machine.
 */
const FAKE_SECURITY = `#!/bin/sh
STORE="$FAKE_KC_STORE"
touch "$STORE"
verb="$1"; shift
name=""
while [ $# -gt 0 ]; do
  case "$1" in
    -a) name="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$verb" in
  add-generic-password)
    IFS= read -r line1
    IFS= read -r line2
    if [ "$line1" != "$line2" ]; then
      echo "passwords don't match" >&2
      exit 1
    fi
    grep -v "	" "$STORE" > /dev/null 2>&1
    TMP="$STORE.tmp"
    grep -v "^$name	" "$STORE" > "$TMP" 2>/dev/null
    mv "$TMP" "$STORE"
    printf '%s\t%s\n' "$name" "$line1" >> "$STORE"
    exit 0
    ;;
  find-generic-password)
    line=$(grep "^$name	" "$STORE" 2>/dev/null | tail -n1)
    if [ -z "$line" ]; then
      echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2
      exit 44
    fi
    printf '%s\n' "$line" | cut -f2-
    exit 0
    ;;
  delete-generic-password)
    if ! grep -q "^$name	" "$STORE" 2>/dev/null; then
      echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2
      exit 44
    fi
    TMP="$STORE.tmp"
    grep -v "^$name	" "$STORE" > "$TMP" 2>/dev/null
    mv "$TMP" "$STORE"
    echo "password has been deleted."
    exit 0
    ;;
  *)
    echo "fake security: unhandled verb $verb" >&2
    exit 2
    ;;
esac
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "og-secret-cli-"));
  const home = join(dir, "home");
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const securityPath = join(binDir, "security");
  writeFileSync(securityPath, FAKE_SECURITY);
  chmodSync(securityPath, 0o755);
  const fakeKcStore = join(dir, "fake-keychain.tsv");

  const run = (args: string[], opts: { input?: string } = {}) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: {
      ...process.env,
      OPENGATE_HOME: home,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FAKE_KC_STORE: fakeKcStore,
      CLAUDE_CODE_SESSION_ID: "secret-cli-test",
    },
    encoding: "utf8",
    input: opts.input,
  });

  return { dir, home, fakeKcStore, run, cleanup: () => rmTree(dir) };
}

test("opengate secret: set (stdin, never argv) / get / list / status / remove, real CLI against a faked security(1)", { skip: process.platform !== "darwin" && "fakes macOS security(1); the backend is chosen by platform (CI on Linux, 04.10)" }, () => {
  const f = setup();
  const name = "opengate-selftest-clitest";
  const value = "cli-round-trip-value-never-on-argv";

  const status0 = f.run(["secret", "status"]);
  assert.equal(status0.status, 0, status0.stderr);
  assert.match(status0.stdout, /backend:\s+macos-keychain/);
  assert.match(status0.stdout, /names:\s+0/);

  const list0 = f.run(["secret", "list"]);
  assert.equal(list0.status, 0, list0.stderr);
  assert.match(list0.stdout, /No secrets in the vault yet/);

  const set = f.run(["secret", "set", name, "--from-stdin"], { input: `${value}\n` });
  assert.equal(set.status, 0, set.stderr);
  assert.match(set.stdout, new RegExp(`Stored "${name}" in macos-keychain\\.`));

  // The fake backend's own store file holds the value (it stands in for the
  // real keychain) — but nothing this process itself wrote should.
  const kcRaw = readFileSync(f.fakeKcStore, "utf8");
  assert.match(kcRaw, new RegExp(value), "sanity: the fake keychain really did receive it");

  const getPlain = f.run(["secret", "get", name]);
  assert.equal(getPlain.status, 0, getPlain.stderr);
  assert.equal(getPlain.stdout.trim(), `"${name}" is set. Add --reveal to print it.`);
  assert.doesNotMatch(getPlain.stdout, new RegExp(value));

  const getReveal = f.run(["secret", "get", name, "--reveal"]);
  assert.equal(getReveal.status, 0, getReveal.stderr);
  assert.equal(getReveal.stdout.trim(), value, "the ONLY command that ever prints the value");

  const list1 = f.run(["secret", "list"]);
  assert.match(list1.stdout, new RegExp(`  ${name}\\n`));
  assert.match(list1.stdout, /1 secret\(s\)/);

  const status1 = f.run(["secret", "status"]);
  assert.match(status1.stdout, /names:\s+1/);

  // ── the leak battery: ledger, log, and the panel's GET /api/secrets ──────
  const ledger = new Ledger(join(f.home, "ledger.db"));
  const rows = ledger.recent(50);
  const setEvent = rows.find((r) => r.eventType === "SecretSet");
  assert.ok(setEvent, "a SecretSet receipt was left");
  assert.deepEqual(JSON.parse(setEvent!.payload ?? "{}"), { name, backend: "macos-keychain" });
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(value), "the value is nowhere in the ledger");

  // route() reads OPENGATE_HOME from THIS process (it is what `opengate
  // panel` would see in the real one) — point it at the CLI subprocess's
  // home for the length of this one call, then put it back.
  const savedHome = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = f.home;
  const secretsApi = route("/api/secrets", new URLSearchParams(), ledger);
  if (savedHome === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = savedHome;
  assert.deepEqual(secretsApi.body, { backend: "macos-keychain", names: [name] });
  assert.doesNotMatch(JSON.stringify(secretsApi.body), new RegExp(value), "the panel API carries names only");
  ledger.close();

  const log = f.run(["log", "5"]);
  assert.match(log.stdout, new RegExp(`secret "${name}" stored in macos-keychain`));
  assert.doesNotMatch(log.stdout, new RegExp(value));

  const doctorOut = f.run(["doctor"]);
  assert.doesNotMatch(doctorOut.stdout, new RegExp(value));
  assert.match(doctorOut.stdout, /vault/);

  const remove = f.run(["secret", "remove", name]);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, new RegExp(`Removed "${name}" from macos-keychain\\.`));

  const getAfterRemove = f.run(["secret", "get", name, "--reveal"]);
  assert.equal(getAfterRemove.status, 1);
  assert.match(getAfterRemove.stderr, new RegExp(`No secret named "${name}"`));

  const list2 = f.run(["secret", "list"]);
  assert.match(list2.stdout, /No secrets in the vault yet/);

  const ledger2 = new Ledger(join(f.home, "ledger.db"));
  const removedEvent = ledger2.recent(50).find((r) => r.eventType === "SecretRemoved");
  assert.ok(removedEvent);
  assert.deepEqual(JSON.parse(removedEvent!.payload ?? "{}"), { name, backend: "macos-keychain" });
  ledger2.close();

  f.cleanup();
});

test("opengate secret set/remove refuse cleanly (exit 3) when no keychain backend is on PATH — no fallback file", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-secret-nobackend-"));
  const home = join(dir, "home");
  const emptyBin = join(dir, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const run = (args: string[], opts: { input?: string } = {}) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    // A PATH with nothing on it: no real `security`, no fake one either.
    env: { OPENGATE_HOME: home, PATH: emptyBin, HOME: dir },
    encoding: "utf8",
    input: opts.input,
  });

  const set = run(["secret", "set", "whatever", "--from-stdin"], { input: "x\n" });
  assert.equal(set.status, 3, set.stderr);
  assert.match(set.stderr, /no keychain available/);

  const remove = run(["secret", "remove", "whatever"]);
  assert.equal(remove.status, 3, remove.stderr);

  const status = run(["secret", "status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /backend: none/);

  rmTree(dir);
});

test("opengate secret set refuses an empty value and an invalid name, without calling the backend", () => {
  const f = setup();
  const empty = f.run(["secret", "set", "opengate-selftest-empty", "--from-stdin"], { input: "" });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Refusing to store an empty secret/);

  const badName = f.run(["secret", "set", "not a valid name", "--from-stdin"], { input: "x\n" });
  assert.notEqual(badName.status, 0);

  f.cleanup();
});

test("help lists the secret subcommands", () => {
  const f = setup();
  const help = f.run(["help"]);
  assert.match(help.stdout, /opengate secret set <name>/);
  assert.match(help.stdout, /opengate secret get <name>/);
  f.cleanup();
});

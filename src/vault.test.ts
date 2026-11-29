import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NoVaultBackendError, detectBackend, secretRef, validSecretName,
  vaultGet, vaultList, vaultRemove, vaultSet, vaultStatus, type ExecFn, type VaultDeps, knownSecretRef } from "./vault.ts";
import { rmTree } from "./fs.testkit.ts";

const home = () => mkdtempSync(join(tmpdir(), "og-vault-"));

/**
 * A fake OS keychain: an in-memory map, plus a call log so tests can assert
 * exactly what argv/stdin each backend produces — most importantly, that a
 * secret value is never IN the argv array, only ever in the piped input.
 */
function fakeBackend() {
  const store = new Map<string, string>();
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const exec: ExecFn = (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "security") {
      const [verb] = args;
      if (verb === "add-generic-password") {
        const name = args[args.indexOf("-a") + 1]!;
        const lines = (input ?? "").split("\n").filter((l) => l.length);
        if (lines.length < 2 || lines[0] !== lines[1]) throw new Error("passwords don't match");
        store.set(name, lines[0]!);
        return "";
      }
      if (verb === "find-generic-password") {
        const name = args[args.indexOf("-a") + 1]!;
        if (!store.has(name)) throw new Error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
        return `${store.get(name)}\n`;
      }
      if (verb === "delete-generic-password") {
        const name = args[args.indexOf("-a") + 1]!;
        if (!store.delete(name)) throw new Error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
        return "password has been deleted.\n";
      }
    }
    if (cmd === "secret-tool") {
      const [verb] = args;
      if (verb === "store") {
        const name = args[args.indexOf("name") + 1]!;
        store.set(name, (input ?? "").replace(/\r?\n$/, ""));
        return "";
      }
      if (verb === "lookup") {
        const name = args[args.indexOf("name") + 1]!;
        if (!store.has(name)) throw new Error("no matching secret");
        return `${store.get(name)}\n`;
      }
      if (verb === "clear") {
        const name = args[args.indexOf("name") + 1]!;
        if (!store.delete(name)) throw new Error("no matching secret");
        return "";
      }
    }
    throw new Error(`unhandled fake exec: ${cmd} ${args.join(" ")}`);
  };
  return { store, calls, exec };
}

function macDeps(dir: string, overrides: Partial<VaultDeps> = {}): { deps: VaultDeps; calls: ReturnType<typeof fakeBackend>["calls"]; store: Map<string, string> } {
  const b = fakeBackend();
  return {
    deps: { platform: "darwin", hasBinary: (bin) => bin === "security", exec: b.exec, indexPath: join(dir, "vault-index.json"), ...overrides },
    calls: b.calls,
    store: b.store,
  };
}

function linuxDeps(dir: string, overrides: Partial<VaultDeps> = {}): { deps: VaultDeps; calls: ReturnType<typeof fakeBackend>["calls"]; store: Map<string, string> } {
  const b = fakeBackend();
  return {
    deps: { platform: "linux", hasBinary: (bin) => bin === "secret-tool", exec: b.exec, indexPath: join(dir, "vault-index.json"), ...overrides },
    calls: b.calls,
    store: b.store,
  };
}

// ── detectBackend ────────────────────────────────────────────────────────────

test("detectBackend: darwin+security → macos-keychain, linux+secret-tool → linux-secret-tool, otherwise null", () => {
  assert.equal(detectBackend({ platform: "darwin", hasBinary: () => true }), "macos-keychain");
  assert.equal(detectBackend({ platform: "darwin", hasBinary: () => false }), null, "darwin without the binary");
  assert.equal(detectBackend({ platform: "linux", hasBinary: () => true }), "linux-secret-tool");
  assert.equal(detectBackend({ platform: "linux", hasBinary: () => false }), null, "linux without the binary");
  assert.equal(detectBackend({ platform: "win32", hasBinary: (bin) => bin === "powershell" }), "windows-dpapi", "S2: DPAPI through Windows PowerShell");
  assert.equal(detectBackend({ platform: "win32", hasBinary: () => false }), null, "windows without PowerShell");
  assert.equal(detectBackend({ platform: "freebsd", hasBinary: () => true }), null, "anything else has no backend even if a binary matches");
});

// ── name validation ──────────────────────────────────────────────────────────

test("validSecretName accepts letters/digits/._- starting with a letter or digit, rejects the rest", () => {
  assert.equal(validSecretName("opengate-selftest-abc123"), true);
  assert.equal(validSecretName("OPENROUTER_API_KEY"), true);
  assert.equal(validSecretName("a.b_c-9"), true);
  assert.equal(validSecretName(""), false);
  assert.equal(validSecretName("-leading-dash"), false);
  assert.equal(validSecretName("has space"), false);
  assert.equal(validSecretName("../etc/passwd"), false);
  assert.equal(validSecretName("--reveal"), false, "must not be mistakable for a flag");
});

test("vaultSet refuses an invalid name before touching any backend", () => {
  const dir = home();
  const { deps, calls } = macDeps(dir);
  assert.throws(() => vaultSet("bad name", "v", deps), /invalid secret name/);
  assert.equal(calls.length, 0, "no exec call happened");
  rmTree(dir);
});

test("vaultSet refuses an empty value", () => {
  const dir = home();
  const { deps } = macDeps(dir);
  assert.throws(() => vaultSet("name", "", deps), /empty secret/);
  rmTree(dir);
});

// ── macOS backend: round trip + argv exposure ───────────────────────────────

test("macOS: set/get/remove round-trips through the fake `security`, and the value is never in argv", () => {
  const dir = home();
  const { deps, calls, store } = macDeps(dir);
  const name = "opengate-selftest-mac";
  const value = ["credential", "value", "that", "must", "never", "reach", "argv"].join("-");

  const backend = vaultSet(name, value, deps);
  assert.equal(backend, "macos-keychain");
  assert.equal(vaultGet(name, deps), value);
  assert.equal(store.get(name), value);

  for (const c of calls) {
    assert.ok(!c.args.join(" ").includes(value), `value leaked into argv: ${c.args.join(" ")}`);
  }
  const setCall = calls.find((c) => c.args[0] === "add-generic-password")!;
  assert.equal(setCall.input, `${value}\n${value}\n`, "the value travels only as stdin, doubled for security(1)'s own confirm prompt");
  assert.deepEqual(setCall.args, ["add-generic-password", "-U", "-a", name, "-s", "opengate", "-w"]);

  assert.equal(vaultRemove(name, deps), "macos-keychain");
  assert.equal(vaultGet(name, deps), undefined, "gone after remove");
  assert.equal(store.has(name), false);

  rmTree(dir);
});

test("macOS: get on a name that was never set returns undefined, never throws", () => {
  const dir = home();
  const { deps } = macDeps(dir);
  assert.equal(vaultGet("never-set", deps), undefined);
  rmTree(dir);
});

test("macOS: remove on a name that was never set throws, and still drops it from the index", () => {
  const dir = home();
  const { deps } = macDeps(dir);
  assert.throws(() => vaultRemove("never-set", deps), /no secret named/);
  assert.deepEqual(vaultList(deps), []);
  rmTree(dir);
});

// ── Linux backend (written, not live-verified — see notes) ─────────────────

test("linux: set/get/remove round-trips through the fake `secret-tool`, value only on stdin", () => {
  const dir = home();
  const { deps, calls, store } = linuxDeps(dir);
  const name = "opengate-selftest-linux";
  const value = ["another", "credential", "value", "never", "on", "argv"].join("-");

  assert.equal(vaultSet(name, value, deps), "linux-secret-tool");
  assert.equal(vaultGet(name, deps), value);
  assert.equal(store.get(name), value);

  for (const c of calls) assert.ok(!c.args.join(" ").includes(value));
  const setCall = calls.find((c) => c.args[0] === "store")!;
  assert.equal(setCall.input, `${value}\n`);
  assert.deepEqual(setCall.args, ["store", "--label", `opengate:${name}`, "service", "opengate", "name", name]);

  assert.equal(vaultRemove(name, deps), "linux-secret-tool");
  assert.equal(vaultGet(name, deps), undefined);
  rmTree(dir);
});

// ── no backend: refuse, never a fallback file ───────────────────────────────

test("no backend available: set/remove throw NoVaultBackendError, get returns undefined — no fallback file", () => {
  const dir = home();
  const deps: VaultDeps = { platform: "win32", hasBinary: () => false, indexPath: join(dir, "vault-index.json") };
  assert.throws(() => vaultSet("name", "value", deps), NoVaultBackendError);
  assert.throws(() => vaultRemove("name", deps), NoVaultBackendError);
  assert.equal(vaultGet("name", deps), undefined);
  const status = vaultStatus(deps);
  assert.equal(status.backend, null);
  rmTree(dir);
});

// ── list/status: names-only index ───────────────────────────────────────────

test("vaultList/vaultStatus reflect set/remove, names only, and the index file never contains a value", () => {
  const dir = home();
  const { deps } = macDeps(dir);
  assert.deepEqual(vaultList(deps), []);
  assert.deepEqual(vaultStatus(deps), { backend: "macos-keychain", count: 0 });

  const alphaValue = ["value", "of", "alpha", "must", "not", "appear", "in", "index"].join("-");
  const betaValue = ["value", "of", "beta", "must", "not", "appear", "in", "index"].join("-");
  vaultSet("alpha", alphaValue, deps);
  vaultSet("beta", betaValue, deps);
  assert.deepEqual(vaultList(deps), ["alpha", "beta"]);
  assert.deepEqual(vaultStatus(deps), { backend: "macos-keychain", count: 2 });

  const raw = readFileSync(deps.indexPath!, "utf8");
  assert.doesNotMatch(raw, /value-of-(alpha|beta)/);
  assert.deepEqual(JSON.parse(raw), { names: ["alpha", "beta"] });

  vaultRemove("alpha", deps);
  assert.deepEqual(vaultList(deps), ["beta"]);
  rmTree(dir);
});

test("vaultList is empty (never throws) when the index file does not exist yet", () => {
  const dir = home();
  assert.deepEqual(vaultList({ indexPath: join(dir, "does-not-exist.json") }), []);
  rmTree(dir);
});

// ── secretRef ────────────────────────────────────────────────────────────────

test("secretRef: vault:NAME reads the keychain, env:NAME and bare NAME read the environment", () => {
  const dir = home();
  const { deps } = macDeps(dir, { env: { OPENROUTER_API_KEY: "env-side-value", OTHER: "other-value" } });
  const vaultValue = ["value", "that", "lives", "only", "in", "the", "fake", "keychain"].join("-");
  vaultSet("my-key", vaultValue, deps);

  assert.equal(secretRef("vault:my-key", deps), vaultValue);
  assert.equal(secretRef("env:OPENROUTER_API_KEY", deps), "env-side-value");
  assert.equal(secretRef("OPENROUTER_API_KEY", deps), "env-side-value", "bare NAME keeps today's env behaviour");
  assert.equal(secretRef("env:MISSING", deps), undefined);
  assert.equal(secretRef("vault:no-such-name", deps), undefined);
  assert.equal(secretRef(undefined, deps), undefined);
  assert.equal(secretRef("", deps), undefined);
  rmTree(dir);
});

test("secretRef backward compatibility: an existing bare-name config (keyEnv/approvers.to) behaves exactly as a plain env lookup did", () => {
  const env = { OPENROUTER_API_KEY: "existing-config-value" };
  // No vault deps at all needed for the bare case — it never touches detectBackend.
  assert.equal(secretRef("OPENROUTER_API_KEY", { env }), "existing-config-value");
  assert.equal(secretRef("OPENGATE_TG_CHAT_OPS", { env: { OPENGATE_TG_CHAT_OPS: "-100555" } }), "-100555");
});

// ── Windows: DPAPI through PowerShell (S2) ──────────────────────────────────
// There is no Windows machine in this run: these tests drive a FAKE PowerShell
// that decodes the -EncodedCommand script, checks what it is asked to do, and
// plays DPAPI as "bound to (user, entropy)". The real ProtectedData call is
// written, not verified live.

function fakePowerShell(user = "alice") {
  const calls: Array<{ cmd: string; args: string[]; input?: string; script: string }> = [];
  const exec: ExecFn = (cmd, args, input) => {
    assert.equal(cmd, "powershell.exe");
    const at = args.indexOf("-EncodedCommand");
    assert.ok(at >= 0, "the script travels encoded, never as a quoted -Command string");
    const script = Buffer.from(args[at + 1]!, "base64").toString("utf16le");
    calls.push({ cmd, args, input, script });
    assert.match(script, /DataProtectionScope\]::CurrentUser/);
    const entropy = /'(opengate-vault-v1:[A-Za-z0-9._-]+)'/.exec(script)?.[1];
    assert.ok(entropy, "the blob is bound to the secret's name");
    const data = Buffer.from((input ?? "").trim(), "base64");
    if (script.includes("::Protect(")) return Buffer.from(JSON.stringify({ user, entropy, data: data.toString("base64") })).toString("base64");
    if (script.includes("::Unprotect(")) {
      const blob = JSON.parse(data.toString("utf8")) as { user: string; entropy: string; data: string };
      if (blob.user !== user || blob.entropy !== entropy) throw new Error("Key not valid for use in specified state.");
      return blob.data;
    }
    throw new Error("unexpected script");
  };
  return { calls, exec };
}

function windowsDeps(dir: string, user = "alice") {
  const ps = fakePowerShell(user);
  const deps: VaultDeps = { platform: "win32", hasBinary: (bin) => bin === "powershell", exec: ps.exec, indexPath: join(dir, "vault-index.json"), vaultDir: join(dir, "vault") };
  return { deps, calls: ps.calls };
}

test("windows: set/get/remove round-trips through DPAPI, the value never on argv, the blob under <home>/vault", () => {
  const dir = home();
  const { deps, calls } = windowsDeps(dir);
  const secret = "ş3cret-value-with-üñíçødé";
  assert.equal(vaultSet("OPENGATE_SYNC_KEY", secret, deps), "windows-dpapi");
  const blobPath = join(dir, "vault", "OPENGATE_SYNC_KEY.dpapi");
  const blob = readFileSync(blobPath, "utf8");
  assert.equal(blob.includes(secret), false);
  assert.equal(vaultGet("OPENGATE_SYNC_KEY", deps), secret);
  for (const call of calls) {
    assert.equal(call.args.some((arg) => arg.includes(secret)), false, "never an argv byte");
    assert.equal(call.script.includes(secret), false, "never in the script either");
    assert.ok(call.args.includes("-NoProfile") && call.args.includes("-NonInteractive"));
  }
  assert.deepEqual(vaultList(deps), ["OPENGATE_SYNC_KEY"]);
  assert.equal(vaultRemove("OPENGATE_SYNC_KEY", deps), "windows-dpapi");
  assert.equal(existsSync(blobPath), false);
  assert.equal(vaultGet("OPENGATE_SYNC_KEY", deps), undefined);
  assert.throws(() => vaultRemove("OPENGATE_SYNC_KEY", deps), /no secret named/);
  rmTree(dir);
});

test("windows: a blob copied to another name or opened by another user does not open", () => {
  const dir = home();
  const { deps } = windowsDeps(dir);
  vaultSet("FIRST", "one", deps);
  copyFileSync(join(dir, "vault", "FIRST.dpapi"), join(dir, "vault", "SECOND.dpapi"));
  assert.equal(vaultGet("SECOND", deps), undefined, "entropy names the secret");
  const other = windowsDeps(dir, "mallory");
  assert.equal(vaultGet("FIRST", other.deps), undefined, "DPAPI CurrentUser scope");
  assert.equal(vaultGet("FIRST", deps), "one");
  rmTree(dir);
});

test("windows: PowerShell failing to protect writes nothing and throws", () => {
  const dir = home();
  const deps: VaultDeps = { platform: "win32", hasBinary: () => true, exec: () => { throw new Error("powershell crashed"); }, indexPath: join(dir, "vault-index.json"), vaultDir: join(dir, "vault") };
  assert.throws(() => vaultSet("NAME", "value", deps), /powershell crashed/);
  assert.equal(existsSync(join(dir, "vault", "NAME.dpapi")), false);
  assert.deepEqual(vaultList(deps), []);
  rmTree(dir);
});

test("knownSecretRef: a vault name the index has never seen is absent without a keychain process — the gate asks it on every Bash call", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-vault-known-"));
  try {
    const { deps, calls } = macDeps(dir);
    assert.equal(knownSecretRef("vault:OPENROUTER_API_KEY", deps), undefined);
    assert.equal(calls.length, 0, "no `security` process for a name never stored");
    vaultSet("OPENROUTER_API_KEY", "sk-or-test-value", deps);
    const before = calls.length;
    assert.equal(knownSecretRef("vault:OPENROUTER_API_KEY", deps), "sk-or-test-value");
    assert.ok(calls.length > before, "a stored name is read from the keychain as before");
    assert.equal(knownSecretRef("SOME_ENV", { ...deps, env: { SOME_ENV: "v" } }), "v", "env references are unchanged");
  } finally {
    rmTree(dir);
  }
});

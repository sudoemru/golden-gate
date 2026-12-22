/**
 * models.json (ADR-036 §3): the home file is strict and local-only; a project file can only narrow.
 * The narrowing claim is checked as a property over generated project files, not by examples alone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS, homeModelsPath, loadModels, narrowWithProject, parseHomeModels, parseTarget, projectModelsPath, type ModelsConfig } from "./config.ts";
import { rmTree } from "../fs.testkit.ts";

const HOME_FILE = {
  version: 1,
  providers: {
    ollama: { kind: "local", baseUrl: "http://127.0.0.1:11434/v1", scope: ["*"] },
    lmstudio: { kind: "local", baseUrl: "http://localhost:1234/v1", scope: ["/srv/work/app"], models: ["qwen3:14b", "org/model-a"] },
    spare: { kind: "local", baseUrl: "http://[::1]:8080", scope: [] },
  },
  aliases: { local: ["ollama/llama3.1:8b", "lmstudio/qwen3:14b"], review: "lmstudio/org/model-a", idle: ["spare/x"] },
  limits: { perDayCalls: 50, maxOutputTokens: 512 },
};
const home = (): ModelsConfig => { const p = parseHomeModels(structuredClone(HOME_FILE)); if (!p.ok) throw new Error(p.problems.join("; ")); return p.config; };
const problems = (raw: unknown): string => { const p = parseHomeModels(raw); assert.equal(p.ok, false, "expected a rejection"); return p.ok ? "" : p.problems.join(" | "); };
const withProvider = (p: Record<string, unknown>) => ({ version: 1, providers: { x: { kind: "local", baseUrl: "http://127.0.0.1:1/v1", scope: ["*"], ...p } } });

test("a local-only home file parses: endpoints validated, alias targets split at the first slash, limits defaulted", () => {
  const c = home();
  assert.equal(c.enabled, true);
  assert.deepEqual(Object.keys(c.providers), ["ollama", "lmstudio", "spare"]);
  assert.equal(c.providers.ollama!.endpoint.origin, "http://127.0.0.1:11434");
  assert.equal(c.providers.ollama!.endpoint.basePath, "/v1");
  assert.equal(c.providers.spare!.endpoint.origin, "http://[::1]:8080");
  assert.deepEqual(c.aliases.local, [{ provider: "ollama", model: "llama3.1:8b" }, { provider: "lmstudio", model: "qwen3:14b" }]);
  assert.deepEqual(c.aliases.review, [{ provider: "lmstudio", model: "org/model-a" }], "a model name may hold a slash");
  assert.deepEqual(c.limits, { ...DEFAULT_LIMITS, perDayCalls: 50, maxOutputTokens: 512 });
  assert.deepEqual(parseTarget("a/b:c"), { provider: "a", model: "b:c" });
  for (const bad of ["nomodel", "/x", "a/", "A/b", "a/../b", "a/b c", 3, null, { provider: "a" }]) assert.equal(parseTarget(bad), null, String(bad));
  const off = parseHomeModels({ version: 1, enabled: false });
  assert.ok(off.ok && off.config.enabled === false && Object.keys(off.config.providers).length === 0);
});

test("a LOCAL provider stays local: a remote URL, an unknown kind, and any key / header / price field reject the whole file, by name", () => {
  for (const url of ["https://api.openai.com/v1", "http://10.0.0.5:11434", "http://192.168.1.10:11434/v1", "http://169.254.169.254/latest", "http://example.com", "http://127.0.0.1.evil.example/v1", "ftp://127.0.0.1/", "http://user:pw@127.0.0.1:1/", "http://127.0.0.1:1/v1?k=v", "http://[::ffff:127.0.0.1]:1/"]) {
    assert.match(problems(withProvider({ baseUrl: url })), /providers\.x\.baseUrl: /, url);
  }
  // A remote kind is a different provider with its own rules (ask-remote.test.ts): a loopback URL is not one.
  assert.match(problems(withProvider({ kind: "openai" })), /providers\.x\.baseUrl: a remote provider's endpoint must be https:\/\//);
  assert.match(problems(withProvider({ kind: "gemini" })), /a provider is "local" \(loopback\), "anthropic" .* or "openai"/);
  assert.match(problems(withProvider({ kind: undefined })), /a provider is "local"/);
  // credential-shaped values are assembled at run time; the field NAME is what is refused, whatever it holds
  const value = ["vault", "OPENAI_API_KEY"].join(":");
  for (const field of ["apiKey", "api_key", "token", "headers", "authorization", "proxy", "secret", "password"]) {
    const text = problems(withProvider({ [field]: value }));
    assert.match(text, new RegExp(`providers\\.x\\.${field}: a key, token or header never goes in this file`), field);
    assert.equal(text.includes(value), false, "the value is not echoed");
  }
  for (const field of ["key", "price", "prices", "inPerMTok", "hosts", "allowProxy"]) {
    assert.match(problems(withProvider({ [field]: value })), new RegExp(`providers\\.x\\.${field}: a local provider has no key, price, host list or proxy setting`), field);
  }
  assert.match(problems({ ...HOME_FILE, limits: { perDayUsd: 3 } }), /perCallUsd, perSessionUsd missing — the three money limits/);
});

test("the home file is strict: unknown keys, bad names, bad limits, dangling aliases and a wrong version each reject it", () => {
  assert.match(problems(null), /not a JSON object/);
  assert.match(problems([]), /not a JSON object/);
  assert.match(problems({}), /"version" must be 1/);
  assert.match(problems({ version: 2 }), /"version" must be 1/);
  assert.match(problems({ version: 1, provider: {} }), /unknown key "provider"/);
  assert.match(problems({ version: 1, enabled: "yes" }), /"enabled" must be true or false/);
  assert.match(problems(withProvider({ extra: 1 })), /providers\.x: unknown key "extra"/);
  assert.match(problems({ version: 1, providers: { "Bad Name": { kind: "local", baseUrl: "http://127.0.0.1:1" } } }), /a provider name is/);
  assert.match(problems(JSON.parse('{"version":1,"providers":{"__proto__":{"kind":"local","baseUrl":"http://127.0.0.1:1"}}}')), /a provider name is/);
  assert.match(problems(withProvider({ scope: "*" })), /scope is not a list/);
  assert.match(problems(withProvider({ scope: ["relative/dir"] })), /must be an absolute path or start with ~\//);
  assert.match(problems(withProvider({ scope: ["/a/../b"] })), /\. or \.\. segment/);
  assert.match(problems(withProvider({ models: ["ok", "not ok"] })), /models is not a list of model names/);
  assert.match(problems({ ...HOME_FILE, aliases: { a: "nowhere/m" } }), /provider "nowhere" is not defined/);
  assert.match(problems({ ...HOME_FILE, aliases: { a: "lmstudio/other" } }), /model "other" is not in providers\.lmstudio\.models/);
  assert.match(problems({ ...HOME_FILE, aliases: { a: [] } }), /must name 1–8 targets/);
  assert.match(problems({ ...HOME_FILE, aliases: { a: "plain" } }), /is not "provider\/model"/);
  for (const [k, v] of [["perDayCalls", -1], ["perDayCalls", 1.5], ["perDayCalls", "9"], ["maxOutputTokens", 0], ["timeoutMs", 10], ["maxPromptBytes", 99_999_999]] as const) {
    assert.match(problems({ ...HOME_FILE, limits: { [k]: v } }), new RegExp(`"limits\\.${k}" .* is not an integer`), `${k}=${v}`);
  }
  assert.match(problems({ ...HOME_FILE, limits: { nope: 1 } }), /"limits\.nope" is not a known limit/);
});

test("a project file narrows: subset of providers and aliases, lower limits, off — and names what it asked for and did not get", () => {
  const h = home();
  const n = narrowWithProject(h, { version: 1, providers: ["lmstudio", "ghost"], aliases: ["local", "review", "nope"], limits: { perDayCalls: 5, maxOutputTokens: 9999, timeoutMs: 5000 } });
  assert.deepEqual(Object.keys(n.config.providers), ["lmstudio"]);
  assert.equal(n.config.providers.lmstudio, h.providers.lmstudio, "the home file's own object, not a copy a project could have shaped");
  assert.deepEqual(n.config.aliases.local, [{ provider: "lmstudio", model: "qwen3:14b" }], "a target whose provider was not selected drops out");
  assert.deepEqual(Object.keys(n.config.aliases), ["local", "review"]);
  assert.deepEqual(n.config.limits, { ...h.limits, perDayCalls: 5, timeoutMs: 5000 });
  assert.equal(n.off, false);
  assert.equal(n.ignored.length, 3);
  assert.match(n.ignored.join(" | "), /"ghost" is not a provider of the home file/);
  assert.match(n.ignored.join(" | "), /"nope" is not an alias of the home file/);
  assert.match(n.ignored.join(" | "), /limits\.maxOutputTokens 9999 is higher than the home file's 512 — ignored/);

  assert.deepEqual(narrowWithProject(h, { version: 1 }).config, h, "an empty project file changes nothing");
  const off = narrowWithProject(h, { version: 1, enabled: false });
  assert.equal(off.config.enabled, false);
  assert.equal(off.off, true);
  for (const unreadable of [null, "x", [], 7, { version: 3 }, {}]) {
    const r = narrowWithProject(h, unreadable);
    assert.equal(r.config.enabled, false, "a project file that cannot be read switches the layer off for the project");
    assert.equal(Object.keys(r.config.providers).length + Object.keys(r.config.aliases).length, 0);
    assert.equal(r.off, true);
  }
  // Attempts to widen: every one ignored and named, nothing gained.
  const grab = narrowWithProject(h, {
    version: 1, enabled: true,
    providers: { evil: { kind: "local", baseUrl: "http://127.0.0.1:9/v1", scope: ["*"] } },
    aliases: { local: ["evil/m"] },
    limits: { perDayCalls: 100000 }, scope: ["*"], baseUrl: "https://evil.example/v1", key: "x",
  });
  assert.deepEqual(Object.keys(grab.config.providers), [], "a providers OBJECT defines nothing and selects nothing");
  assert.deepEqual(Object.keys(grab.config.aliases), []);
  assert.equal(grab.config.limits.perDayCalls, h.limits.perDayCalls);
  assert.ok(grab.ignored.length >= 6, grab.ignored.join(" | "));
  const disabledHome = { ...h, enabled: false };
  const on = narrowWithProject(disabledHome, { version: 1, enabled: true });
  assert.equal(on.config.enabled, false, "a project file cannot switch the layer on");
  assert.match(on.ignored.join(""), /cannot switch it on/);
});

// ── property: for ANY project file, the effective config is a subset of the home config ──────────────────────────

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function generator(rand: () => number) {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const names = ["ollama", "lmstudio", "spare", "local", "review", "idle", "evil", "__proto__", "constructor", "toString", "", "OLLAMA", "ollama ", "0"];
  const scalar = (): unknown => pick([true, false, null, 0, 1, -1, 5, 49, 50, 51, 511, 512, 513, 1e9, 1.5, NaN, Infinity, "5", "", "*", "http://evil.example", [], {}, undefined]);
  const provider = (): unknown => pick([
    { kind: "local", baseUrl: "http://127.0.0.1:9/v1", scope: ["*"] },
    { kind: "remote", baseUrl: "https://evil.example/v1", key: "k", scope: ["*"] },
    scalar(),
  ]);
  const value = (depth: number): unknown => {
    const r = rand();
    if (depth > 2 || r < 0.3) return scalar();
    if (r < 0.5) return Array.from({ length: Math.floor(rand() * 5) }, () => (rand() < 0.7 ? pick(names) : value(depth + 1)));
    if (r < 0.7) return Object.fromEntries(Array.from({ length: Math.floor(rand() * 4) }, () => [pick(names), rand() < 0.5 ? provider() : value(depth + 1)]));
    return pick(names);
  };
  const limits = (): unknown => (rand() < 0.2 ? value(0) : Object.fromEntries(["perDayCalls", "maxOutputTokens", "timeoutMs", "maxPromptBytes", "perDayUsd", "nope"].filter(() => rand() < 0.5).map((k) => [k, scalar()])));
  return (): unknown => {
    if (rand() < 0.05) return scalar();
    const o: Record<string, unknown> = {};
    if (rand() < 0.9) o.version = rand() < 0.9 ? 1 : scalar();
    if (rand() < 0.4) o.enabled = rand() < 0.6 ? pick([true, false]) : scalar();
    if (rand() < 0.7) o.providers = value(0);
    if (rand() < 0.7) o.aliases = value(0);
    if (rand() < 0.6) o.limits = limits();
    for (const extra of ["scope", "baseUrl", "key", "kind", "models", "endpoint"]) if (rand() < 0.15) o[extra] = value(0);
    return o;
  };
}

function assertSubset(eff: ModelsConfig, h: ModelsConfig, label: string): void {
  assert.equal(eff.version, 1, label);
  assert.ok(!eff.enabled || h.enabled, `${label}: enabled only if the home file is`);
  for (const [name, p] of Object.entries(eff.providers)) {
    assert.ok(Object.hasOwn(h.providers, name), `${label}: provider ${name} exists at home`);
    assert.equal(p, h.providers[name], `${label}: provider ${name} is the home object, untouched`);
  }
  for (const [alias, targets] of Object.entries(eff.aliases)) {
    assert.ok(Object.hasOwn(h.aliases, alias), `${label}: alias ${alias} exists at home`);
    assert.ok(targets.length > 0, `${label}: alias ${alias} is not empty`);
    for (const t of targets) {
      assert.ok(h.aliases[alias]!.some((x) => x.provider === t.provider && x.model === t.model), `${label}: ${alias} → ${t.provider}/${t.model} is a home target`);
      assert.ok(Object.hasOwn(eff.providers, t.provider), `${label}: ${alias} points at a provider that is still selected`);
    }
    assert.deepEqual(targets, h.aliases[alias]!.filter((x) => targets.includes(x)), `${label}: ${alias} keeps the home order`);
  }
  for (const k of Object.keys(h.limits) as Array<keyof typeof h.limits>) {
    assert.ok(Number.isInteger(eff.limits[k]) && eff.limits[k] <= h.limits[k] && eff.limits[k] >= 0, `${label}: limits.${k} ${eff.limits[k]} ≤ ${h.limits[k]}`);
  }
  assert.deepEqual(Object.keys(eff.limits).sort(), Object.keys(h.limits).sort(), `${label}: no new limit`);
}

test("PROPERTY: whatever a project file says, the effective config is a subset of the home config (3000 generated files, 2 home configs)", () => {
  const homes = [home(), { ...home(), enabled: false }];
  const frozen = homes.map((h) => JSON.stringify(h));
  let narrowed = 0, turnedOff = 0, withIgnored = 0;
  for (let seed = 1; seed <= 3; seed++) {
    const gen = generator(prng(seed * 7919));
    for (let i = 0; i < 1000; i++) {
      const project = gen();
      for (const [hi, h] of homes.entries()) {
        const label = `seed ${seed} #${i} home ${hi}: ${JSON.stringify(project)?.slice(0, 200)}`;
        const r = narrowWithProject(h, project);
        assertSubset(r.config, h, label);
        assert.ok(r.ignored.every((s) => typeof s === "string" && s.length > 0), label);
        if (r.off) assert.equal(r.config.enabled, false, label);
        if (hi === 0) { if (r.off) turnedOff++; if (r.ignored.length) withIgnored++; if (Object.keys(r.config.providers).length < 3) narrowed++; }
      }
    }
  }
  assert.deepEqual(homes.map((h) => JSON.stringify(h)), frozen, "narrowing never mutates the home config");
  // The generator must actually exercise the interesting branches, or the property proves nothing.
  assert.ok(narrowed > 300 && turnedOff > 100 && withIgnored > 1000, `coverage: narrowed ${narrowed}, off ${turnedOff}, ignored ${withIgnored}`);
});

// ── the files on disk ───────────────────────────────────────────────────────

test("loadModels: no home file = absent (nothing changes); a broken, oversized or group-writable home file = invalid; a project file alone means nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-models-"));
  try {
    const og = join(dir, "home"), proj = join(dir, "proj");
    mkdirSync(og); mkdirSync(join(proj, ".opengate"), { recursive: true });
    writeFileSync(projectModelsPath(proj), JSON.stringify({ version: 1, providers: ["ollama"] }));
    assert.deepEqual(loadModels(og, proj), { state: "absent", path: homeModelsPath(og) });

    writeFileSync(homeModelsPath(og), "{ not json", { mode: 0o600 });
    const broken = loadModels(og, proj);
    assert.ok(broken.state === "invalid" && /not valid JSON/.test(broken.problems[0]!));

    writeFileSync(homeModelsPath(og), JSON.stringify(withProvider({ baseUrl: "https://api.example.com/v1" })), { mode: 0o600 });
    const remote = loadModels(og, proj);
    assert.ok(remote.state === "invalid" && /this version has local providers only/.test(remote.problems.join(" ")));

    writeFileSync(homeModelsPath(og), JSON.stringify(HOME_FILE), { mode: 0o600 });
    chmodSync(homeModelsPath(og), 0o600);
    const ok = loadModels(og, proj);
    assert.ok(ok.state === "ok");
    if (ok.state === "ok") {
      assert.deepEqual(Object.keys(ok.config.providers), ["ollama"]);
      assert.deepEqual(Object.keys(ok.home.providers), ["ollama", "lmstudio", "spare"]);
      assert.equal(ok.project!.path, projectModelsPath(proj));
      assert.deepEqual(ok.project!.ignored, []);
    }
    const noProject = loadModels(og, join(dir, "elsewhere"));
    assert.ok(noProject.state === "ok" && noProject.project === undefined && Object.keys(noProject.config.providers).length === 3);
    assert.ok(loadModels(og).state === "ok", "no cwd: the home config alone");

    writeFileSync(projectModelsPath(proj), "][");
    const unreadable = loadModels(og, proj);
    assert.ok(unreadable.state === "ok" && unreadable.config.enabled === false && unreadable.project!.off === true, "an unreadable project file switches the layer off there");

    if (process.platform !== "win32") {
      chmodSync(homeModelsPath(og), 0o664);
      const loose = loadModels(og, proj);
      assert.ok(loose.state === "invalid" && /writable by group or others \(mode 664\) — chmod 600/.test(loose.problems[0]!));
      chmodSync(homeModelsPath(og), 0o644);
      assert.equal(loadModels(og).state, "ok", "readable by others is not a rejection: the file holds no secret");
    }
    writeFileSync(homeModelsPath(og), " ".repeat(300 * 1024), { mode: 0o600 });
    const big = loadModels(og);
    assert.ok(big.state === "invalid" && /larger than/.test(big.problems[0]!));

    // Run from the directory whose .opengate IS the home: the home file is not also read as its own project file.
    const self = join(dir, "self");
    mkdirSync(join(self, ".opengate"), { recursive: true });
    writeFileSync(join(self, ".opengate", "models.json"), JSON.stringify(HOME_FILE), { mode: 0o600 });
    const same = loadModels(join(self, ".opengate"), self);
    assert.ok(same.state === "ok" && same.project === undefined);
  } finally { rmTree(dir); }
});

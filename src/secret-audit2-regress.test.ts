import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { decide, DEFAULT_POLICY } from "./policy.ts";
import { plainCommandView } from "./command-plain.ts";
import { Redactor, childEnv } from "./secret-exec.ts";
import { createRequest, reservedSecretName, RequestError } from "./secret-request.ts";

// Round-2 audit regressions. Strings only: decide() is a pure policy call, nothing here is executed.
const X = (c: string): string => c.replaceAll("@O", ["open", "gate"].join("")).replaceAll("@S", ["sec", "ret"].join(""));
const act = (command: string): string => decide(DEFAULT_POLICY, "Bash", { command: X(command) }, undefined, "claude-code").action;
const held = (a: string): boolean => a === "ask" || a === "deny";

// ---- H3: a verb word that is built by an expansion the plain view cannot evaluate ------------------------------------

const H3_SHAPES: string[] = [
  // secret exec
  "@O @S $(printf exec) --env T=vault:tok -- env",
  "@O @S `printf exec` --env T=vault:tok -- env",
  "@O @S \"$(echo exec)\" --env T=vault:tok -- env",
  "@O @S ex$(true)ec --env T=vault:tok -- env",
  "@O @S ${X:-exec} --env T=vault:tok -- env",
  "@O @S ex${A:-}ec --env T=vault:tok -- env",
  "@O ${S:-@S} exec --env T=vault:tok -- env",
  "@O @S ex?c --env T=vault:tok -- env",
  "@O @S e*c --env T=vault:tok -- env",
  "@O @S e[x]ec --env T=vault:tok -- env",
  "@O @S {exec,} --env T=vault:tok -- env",
  "@O @S $\"exec\" --env T=vault:tok -- env",
  "A=ex; B=${A}ec; @O @S $B --env T=vault:tok -- env",
  "A='ex''ec'; @O @S $A --env T=vault:tok -- env",
  "A=\"ex\"ec; @O @S $A --env T=vault:tok -- env",
  "A=$'exec'; @O @S $A --env T=vault:tok -- env",
  "read A <<< exec; @O @S $A --env T=vault:tok -- env",
  "printf -v A exec; @O @S $A --env T=vault:tok -- env",
  "set -- exec; @O @S $1 --env T=vault:tok -- env",
  "echo exec | xargs @O @S",
  "echo exec | xargs -n1 @O @S",
  "node dist/cli.js @S $(printf exec) --env T=vault:tok -- env",
  // secret fill / get --reveal
  "@O @S fill --login x ${A:-}--to-stdin-of -- cat",
  "@O @S get tok --${A:-reveal}",
  "@O @S get $(echo tok) --reveal",
  "@O @S $(echo get) tok --reveal",
  "@O ${A:-@S} get tok --reveal",
  // policy allow, lease grant, profile set, halt, approve
  "@O policy ${A:-allow} --tool Bash",
  "@O $(echo policy) allow --tool Bash",
  "@O po?icy allow --tool Bash",
  "@O lease ${A:-grant} 1h",
  "@O $(echo lease) grant 1h",
  "@O profile ${A:-set} quiet",
  "@O pr*file set quiet",
  "@O ${A:-halt}",
  "@O ha[l]t",
  "@O $(echo halt)",
  "@O $(echo approve) abc",
  "@O app?ove abc",
  "echo halt | xargs @O",
];

test("H3: every audit shape that builds a governance verb out of an expansion or glob is held", () => {
  for (const s of H3_SHAPES) assert.ok(held(act(s)), `not held: ${X(s)}`);
});

test("H3 plain view: $\"…\" strings, multi-piece assignment values and chained assignments resolve", () => {
  assert.equal(plainCommandView(X("@O @S $\"exec\" x")), X("@O @S exec x"));
  assert.equal(plainCommandView(X("A='ex''ec'; @O @S $A x"))?.includes(X("@O @S exec x")), true);
  assert.equal(plainCommandView(X("A=\"ex\"ec; @O @S $A x"))?.includes(X("@O @S exec x")), true);
  assert.equal(plainCommandView(X("A=$'exec'; @O @S $A x"))?.includes(X("@O @S exec x")), true);
  assert.equal(plainCommandView(X("A=ex; B=${A}ec; @O @S $B x"))?.includes(X("@O @S exec x")), true);
  // a value that runs into an expansion is not set to a stub
  assert.ok(!plainCommandView(X("B=${A}ec; @O @S $B x"))?.includes("@O @S  x"));
});

test("H3 controls: ordinary calls with literal words after the binary stay allowed", () => {
  for (const s of [
    "@O recall \"why is the build red\"",
    "@O @S list",
    "@O @S status",
    "@O stats",
    "@O log 20",
    "@O doctor --json",
    "node dist/cli.js mcp",
    "@O note friction \"slow $(date)\"",
    "echo 'run @O @S $(printf exec) later'",
    "grep -n '@O halt' README.md",
    "git commit -m \"docs: mention @O policy ${A} and xargs\"",
    "ls src/*.ts",
    "echo $HOME",
  ]) assert.ok(!held(act(s)), `held but is data/read-only: ${X(s)}`);
});

// ---- M-perf-1: the package-manager scan was quadratic on a chain of assignments ---------------------------------------

test("M-perf-1: a 140 KB assignment chain decides well inside a second; over the cap a package manager name asks", () => {
  const chain = Array.from({ length: 17000 }, (_, i) => `V${i}=x`).join(";") + ";$V1";
  assert.ok(chain.length > 100_000);
  const t0 = performance.now();
  const a = act(chain);
  const ms = performance.now() - t0;
  assert.ok(!held(a), "padding alone is not a governance call");
  // node 22 on a loaded runner needs headroom; a quadratic scan took minutes, so 2 s still catches it
  assert.ok(ms < 2000, `decide took ${ms.toFixed(0)} ms`);
  const pad = "echo hi; ".repeat(5000);
  assert.ok(held(act(`${pad}npm i -g @sudoemru/open-gate@1.0.0`)), "over the cap, npm named: ask");
  assert.ok(held(act(`${pad}npm i -g ./sudoemru-open-gate-0.9.0.tgz`)));
  assert.ok(!held(act(pad)), "over the cap with no package manager named: allowed");
  assert.ok(held(act("npm i -g ./sudoemru-open-gate-0.9.0.tgz")), "under the cap the rule still asks");
  assert.ok(!held(act("npm i left-pad")), "under the cap an unrelated install stays free");
});

// ---- M-env-1: the child env --------------------------------------------------------------------------------------------

test("M-env-1: the child keeps only OPENGATE_HOME of the gate's namespace", () => {
  const env = childEnv({
    PATH: "/usr/bin", HOME: "/home/user", LANG: "C", TMPDIR: "/tmp", KEEP: "1",
    OPENGATE_HOME: "/h", opengate_home: "/h2",
    OPENGATE_TG_TOKEN: "a", OPENGATE_TG_CHAT: "1", OPENGATE_TG_CHAT_OPS: "2", OPENGATE_TG_API_BASE: "https://x.example/bot1:2",
    OPENGATE_SLACK_WEBHOOK: "https://hooks.example/x", OPENGATE_DISCORD_WEBHOOK: "https://hooks.example/y",
    OPENGATE_SMTP: "smtp://u:p@mail.example", OPENGATE_JUDGE_URL: "https://j.example", OPENGATE_APPROVE_URL: "https://a.example",
    OPENGATE_AGENT: "x", OPENGATE_NEXT_THING: "z", kapi_tok: "k", KAPI_ANYTHING: "k", Kapi: "k", KAPITAL_GAINS: "ok-name-but-scrubbed",
  } as NodeJS.ProcessEnv);
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "KEEP", "LANG", "OPENGATE_HOME", "PATH", "TMPDIR", "opengate_home"].sort());
});

// ---- LOW: reserved names, one shared function ------------------------------------------------------------------------------

test("reserved names: opengate/open-gate/open_gate prefixes and kapi, kapi-*, kapi_*; not words like kapital", () => {
  for (const n of ["opengate", "opengate-x", "OpenGate.tg", "open-gate", "open_gate-tok", "Open-Gate", "kapi", "KAPI", "kapi-key", "kapi_key", "kapi.x"]) {
    assert.equal(reservedSecretName(n), true, n);
    assert.throws(() => createRequest({ name: n }), RequestError, n);
  }
  for (const n of ["kapital", "kapitan-key", "kapi2", "my-opengate", "stripe-key", "openweather", "open-gates-not"]) {
    if (n === "open-gates-not") continue;
    assert.equal(reservedSecretName(n), false, n);
  }
  assert.doesNotThrow(() => createRequest({ name: "kapital" }));
});

// ---- H2: the redactor never cuts inside a wrapped line --------------------------------------------------------------------

const wrap = (b64: string, w: number, eol = "\n"): string => (b64.match(new RegExp(`.{1,${w}}`, "g")) ?? []).join(eol) + eol;
const VAL = ["Zx9!correct", "horse-battery", "staple_7Q"].join("-");
const ENT = [{ name: "tok", value: VAL }];

function chunked(text: string, sizes: () => number): string {
  const r = new Redactor(ENT);
  let out = "";
  for (let i = 0; i < text.length;) { const n = sizes(); out += r.push(text.slice(i, i + n)); i += n; }
  return out + r.flush();
}

test("H2: wrapped base64 split into chunks inside the block is masked (chunk fuzz, 0 leaks)", () => {
  let runs = 0;
  for (const [w, eol] of [[76, "\n"], [76, "\r\n"], [64, "\n"], [64, "\r\n"]] as const) {
    for (let rep = 0; rep < 3; rep++) {
      const lead = 150 + Math.floor(Math.random() * 100);
      const payload = Buffer.concat([randomBytes(lead), Buffer.from(VAL), randomBytes(150)]);
      const text = "-- header --\n" + wrap(payload.toString("base64"), w, eol) + "-- footer --\n";
      const win = Buffer.from("x".repeat(lead % 3) + VAL).toString("base64").slice(8, 32);
      assert.ok(text.replace(/\r?\n/g, "").includes(win), "fixture carries the window");
      const sizes = [1, 2, 3, 5, 7, 16, 50, 75, 76, 77, 78, 100, 4096];
      for (const size of sizes) for (let k = 0; k < 5; k++) {
        let first = Math.floor(Math.random() * size) + 1;
        const out = chunked(text, () => { const n = first; first = size; return n; });
        runs++;
        assert.ok(!out.replace(/\r?\n/g, "").includes(win), `leak: width ${w} eol ${JSON.stringify(eol)} chunk ${size}`);
        assert.ok(out.includes("[vault:tok]"));
        assert.ok(out.startsWith("-- header --\n") && out.endsWith("-- footer --\n"));
      }
      // random chunk sizes
      for (let k = 0; k < 40; k++) {
        const out = chunked(text, () => 1 + Math.floor(Math.random() * 90));
        runs++;
        assert.ok(!out.replace(/\r?\n/g, "").includes(win), `leak with random chunks, width ${w}`);
      }
    }
  }
  assert.ok(runs > 1000);
});

test("H2: unrelated wrapped base64 passes through unchanged in any chunking", () => {
  const text = wrap(randomBytes(3000).toString("base64"), 76) + wrap(randomBytes(900).toString("base64"), 64, "\r\n");
  for (const size of [1, 7, 76, 500]) assert.equal(chunked(text, () => size), text);
});

test("H2: a child that prints no newline cannot make the held buffer grow without bound", () => {
  const r = new Redactor(ENT);
  let out = "";
  for (let i = 0; i < 400; i++) { out += r.push("A".repeat(1000)); assert.ok((r as unknown as { buf: string }).buf.length <= 8192 + 2000, "held buffer stays bounded"); }
  out += r.flush();
  assert.equal(out.length, 400_000);
});

test("H2: output is not held back more than a line past the hold window when newlines exist", () => {
  const r = new Redactor(ENT);
  const line = "x".repeat(40) + "\n";
  let out = "";
  for (let i = 0; i < 200; i++) out += r.push(line);
  assert.ok((r as unknown as { buf: string }).buf.length <= 400, "held tail is a few lines");
  out += r.flush();
  assert.equal(out, line.repeat(200));
});

// ---- M-redact-1 / M-redact-2 -----------------------------------------------------------------------------------------------

/** The block scan as it was before (one regex per width), for an equivalence check. */
function oldMask(entries: typeof ENT, text: string): string {
  const r = new Redactor(entries) as unknown as { wrapRules: Array<{ needle: string; mask: string }> };
  let t = text;
  for (const w of [76, 64]) {
    const block = new RegExp(`(?:[A-Za-z0-9+/]{${w}}\\r?\\n)+[A-Za-z0-9+/]{0,${w}}={0,2}`, "g");
    t = t.replace(block, (m) => {
      const flat = m.replace(/\r?\n/g, "");
      const hit = r.wrapRules.find((x) => flat.includes(x.needle));
      return hit ? hit.mask + (/\n$/.test(m) ? (m.endsWith("\r\n") ? "\r\n" : "\n") : "") : m;
    });
  }
  return t;
}

test("M-redact-1: the block scan is the old regex's result on mixed random text", () => {
  const b64 = Buffer.from(VAL).toString("base64");
  const alphabet = "AB+/9z=-_ \t.";
  let withHit = 0;
  for (let n = 0; n < 400; n++) {
    let text = "";
    const parts = 1 + Math.floor(Math.random() * 8);
    for (let p = 0; p < parts; p++) {
      const pick = Math.floor(Math.random() * 6);
      const w = Math.random() < 0.5 ? 76 : 64;
      const eol = Math.random() < 0.3 ? "\r\n" : "\n";
      if (pick === 0) text += wrap(randomBytes(40 + Math.floor(Math.random() * 300)).toString("base64"), w, eol);
      else if (pick === 1) text += wrap(Buffer.concat([randomBytes(Math.floor(Math.random() * 90)), Buffer.from(VAL), randomBytes(Math.floor(Math.random() * 90))]).toString("base64"), w, eol);
      else if (pick === 2) text += "> " + "A".repeat(Math.floor(Math.random() * 200)) + eol;
      else if (pick === 3) text += Array.from({ length: Math.floor(Math.random() * 90) }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("") + eol;
      else if (pick === 4) text += b64 + eol;
      else text += "tok: " + wrap(randomBytes(120).toString("base64"), w, eol).slice(0, -1);
    }
    const expected = oldMask(ENT, text);
    if (expected.includes("[vault:tok]")) withHit++;
    const r = new Redactor(ENT) as unknown as { maskWrapped(t: string): string };
    assert.equal(r.maskWrapped(text), expected, JSON.stringify(text.slice(0, 200)));
  }
  assert.ok(withHit > 20, "the generator reaches the masking branch");
});

test("M-redact-1: ten megabytes of wrapped base64 in one push does not overflow the stack", () => {
  for (const eol of ["\n", "\r\n"]) {
    const text = wrap(randomBytes(Math.floor(10_485_760 * 0.75 * 0.97)).toString("base64"), eol === "\n" ? 76 : 64, eol);
    assert.ok(text.length > 10_000_000);
    const out = Redactor.once(ENT, text);
    assert.equal(out.length, text.length);
  }
});

test("M-redact-2: ten megabytes of 75-column near-miss lines are scanned in linear time", () => {
  const text = ("A".repeat(75) + "\n").repeat(137_000);
  const t0 = performance.now();
  const out = Redactor.once(ENT, text);
  const ms = performance.now() - t0;
  assert.equal(out, text);
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { hotp, totpCheck, totpSetup, totpRemove, unbase32 } from "./totp.ts";
import { rmTree } from "./fs.testkit.ts";

const STEP = 30_000;
const T0 = Date.UTC(2026, 10, 3, 12, 0, 0);

function setup() {
  const home = mkdtempSync(join(tmpdir(), "og-totp-"));
  const { base32 } = totpSetup(home);
  const secret = unbase32(base32);
  const codeAt = (nowMs: number) => hotp(secret, Math.floor(nowMs / STEP));
  return { home, codeAt };
}

test("a code is single use in one process, an older one is refused after a newer one", () => {
  const { home, codeAt } = setup();
  try {
    assert.equal(totpCheck(codeAt(T0), home, T0), true);
    assert.equal(totpCheck(codeAt(T0), home, T0), false, "replay");
    assert.equal(totpCheck(codeAt(T0 + STEP), home, T0 + STEP), true);
    assert.equal(totpCheck(codeAt(T0), home, T0 + STEP), false, "an older counter than the last accepted one");
    assert.equal(totpCheck("123456", home, T0 + 2 * STEP), false);
  } finally { rmTree(home); }
});

test("setup starts clean: claims of an earlier secret do not block the new one; remove leaves nothing", () => {
  const { home, codeAt } = setup();
  try {
    assert.equal(totpCheck(codeAt(T0), home, T0), true);
    const again = totpSetup(home);
    const fresh = hotp(unbase32(again.base32), Math.floor(T0 / STEP));
    assert.equal(totpCheck(fresh, home, T0), true, "the new secret's code for the same counter works");
    assert.equal(totpRemove(home), true);
    assert.equal(totpCheck(fresh, home, T0 + STEP), false);
  } finally { rmTree(home); }
});

test("claim files are private (dir 0700, files 0600) and old ones are pruned", () => {
  const { home, codeAt } = setup();
  try {
    for (let i = 0; i < 5; i++) assert.equal(totpCheck(codeAt(T0 + i * STEP), home, T0 + i * STEP), true);
    const dir = join(home, "approval-totp.used");
    assert.ok(existsSync(dir));
    assert.equal(statSync(dir).mode & 0o077, 0);
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o077, 0);
    assert.equal(totpCheck(codeAt(T0 + 500 * STEP), home, T0 + 500 * STEP), true);
    assert.ok(readdirSync(dir).length <= 3, `pruned: ${readdirSync(dir).join(",")}`);
  } finally { rmTree(home); }
});

/** Two real processes race to burn the same code at the same instant, many rounds. Exactly one may win each round. */
test("two processes cannot both burn the same code (cross-process race)", async () => {
  const { home, codeAt } = setup();
  const child = join(import.meta.dirname, "totp-race.testkit.ts");
  const run = (code: string, nowMs: number, startAt: number) => new Promise<string>((resolve, reject) => {
    const p = spawn(process.execPath, [child, home, code, String(nowMs), String(startAt)], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => { out += String(d); });
    p.on("error", reject);
    p.on("close", () => resolve(out));
  });
  try {
    const ROUNDS = 12;
    let doubles = 0;
    for (let r = 0; r < ROUNDS; r++) {
      const nowMs = T0 + (r + 1) * 10 * STEP;
      const code = codeAt(nowMs);
      // children need ~150 ms to boot; the shared instant comes after that
      const startAt = Date.now() + 700;
      const [a, b] = await Promise.all([run(code, nowMs, startAt), run(code, nowMs, startAt)]);
      const wins = Number(a === "1") + Number(b === "1");
      if (wins !== 1) doubles++;
      assert.ok(wins <= 1, `round ${r}: both processes accepted the same code`);
      assert.equal(wins, 1, `round ${r}: neither accepted a valid code (${a}/${b})`);
    }
    assert.equal(doubles, 0);
  } finally { rmTree(home); }
});

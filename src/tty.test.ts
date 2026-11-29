import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { readSecret } from "./tty.ts";

const fakeTty = () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, raw: [] as boolean[], setRawMode(on: boolean) { this.raw.push(on); return this; } });
  const out: string[] = [];
  const output = Object.assign(new PassThrough(), { write: (s: string) => { out.push(s); return true; } });
  return { input, output, out };
};

test("at a terminal nothing typed is echoed, Ctrl+Enter's escape sequence is dropped, backspace works", async () => {
  const t = fakeTty();
  const p = readSecret("Token: ", { input: t.input, output: t.output as never });
  t.input.write("12345:AAxyz\u001b[27;5;13~Q\u007f!");
  t.input.write("\r");
  assert.equal(await p, "12345:AAxyz!");
  assert.deepEqual(t.input.raw, [true, false], "raw mode on, then restored");
  assert.ok(!t.out.join("").includes("12345"), "the secret never reaches the screen");
});

test("Ctrl-C at the prompt cancels instead of storing a half-typed secret", async () => {
  const t = fakeTty();
  const p = readSecret("Token: ", { input: t.input, output: t.output as never });
  t.input.write("abc\u0003");
  await assert.rejects(p, /cancelled/);
});

test("piped input is read exactly as before: one trailing newline dropped, nothing else touched", async () => {
  const input = new PassThrough();
  const p = readSecret("unused", { input });
  input.end(" spaced value \n");
  assert.equal(await p, " spaced value ");
});

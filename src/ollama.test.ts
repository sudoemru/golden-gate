import { test } from "node:test";
import assert from "node:assert/strict";
import { pickModel, NoModelError } from "./ollama.ts";

const tags = (...names: string[]) => names.map((name) => ({ name }));

test("an explicit choice always wins", () => {
  assert.equal(pickModel({ OPENGATE_MODEL: "llama3:8b" }, tags("qwen3:14b")), "llama3:8b");
  // …even when Ollama reports nothing, because it may not be Ollama at all.
  assert.equal(pickModel({ OPENGATE_MODEL: "llama3:8b" }, []), "llama3:8b");
});

test("one installed model is simply used, whatever it is called", () => {
  // Nobody should have to configure anything to distil for the first time.
  assert.equal(pickModel({}, tags("huihui_ai/qwen3-abliterated:14b")), "huihui_ai/qwen3-abliterated:14b");
});

test("with several installed, a known instruction-following family is preferred", () => {
  assert.equal(pickModel({}, tags("nomic-embed-text:latest", "qwen3:14b")), "qwen3:14b");
  assert.equal(pickModel({}, tags("all-minilm:latest", "llama3.2:3b")), "llama3.2:3b");
});

test("an embedding model is never chosen on its own merits", () => {
  // It would return nonsense from a chat endpoint, and the failure would look
  // like a bad prompt rather than a bad model.
  assert.throws(() => pickModel({}, tags("nomic-embed-text:latest", "all-minilm:latest")), NoModelError);
});

test("an unfamiliar but plausible model is used rather than refused", () => {
  assert.equal(pickModel({}, tags("some-new-thing:7b")), "some-new-thing:7b");
});

test("no models at all is an error that says what to do", () => {
  assert.throws(() => pickModel({}, []), (err: Error) => {
    assert.ok(err instanceof NoModelError);
    assert.match(err.message, /ollama pull/i);
    return true;
  });
});

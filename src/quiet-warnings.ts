/**
 * Node 22 prints "ExperimentalWarning: SQLite is an experimental feature" on
 * every direct `opengate …` call. The hooks pass --disable-warning, but a
 * shebang cannot portably (Alpine's busybox env has no -S), and Node 24 no
 * longer warns at all — measured 03.10.2026 on 22.23.2 and 24.18.0.
 *
 * cli.ts imports this first, before anything loads node:sqlite (ESM evaluates
 * imports in order). Only that one warning is dropped; every other warning is
 * handed to Node's own listeners and prints exactly as before.
 */
const keep = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /\bSQLite\b/.test(w.message)) return;
  for (const l of keep) l.call(process, w);
});

export {};

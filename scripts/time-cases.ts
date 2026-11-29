// Dev tool: time normaliseInput on every 200 KB hostile case of a checkout's redos testkit.  node --no-warnings scripts/time-cases.ts <checkout> [size]
import { resolve } from "node:path";
const root = resolve(process.argv[2] ?? ".");
const size = Number(process.argv[3] ?? 200_000);
const kit = await import(`${root}/src/redos-inputs.testkit.ts`);
const { normaliseInput, decide, DEFAULT_POLICY } = await import(`${root}/src/policy.ts`);
const times: Array<[number, string]> = [];
let total = 0;
for (const c of kit.cases(size)) {
  const t0 = performance.now();
  normaliseInput(c.toolInput);
  const dt = performance.now() - t0;
  total += dt;
  times.push([dt, c.name]);
}
times.sort((a, b) => b[0] - a[0]);
console.log(JSON.stringify({ root, cases: times.length, normaliseTotalMs: Math.round(total), slowest: times.slice(0, 8).map(([t, n]) => `${n}:${Math.round(t)}ms`) }));
let dtotal = 0;
const dt: Array<[number, string]> = [];
for (const c of kit.cases(size)) {
  const t0 = performance.now();
  decide(DEFAULT_POLICY, c.toolName, c.toolInput);
  const d = performance.now() - t0;
  dtotal += d; dt.push([d, c.name]);
}
dt.sort((a, b) => b[0] - a[0]);
console.log(JSON.stringify({ decideTotalMs: Math.round(dtotal), slowest: dt.slice(0, 8).map(([t, n]) => `${n}:${Math.round(t)}ms`) }));

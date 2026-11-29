/**
 * `opengate compliance export` / `compliance verify` (ADR-026): a signed evidence pack.
 *
 * Files: summary.md (for a person), evidence.json (everything, machine-readable), controls.csv,
 * gate-decisions.csv (aggregated, no per-call rows), approvals.csv, policy-changes.csv, events.csv
 * (halt / MCP / anchor receipts), chain-anchor.json (the chain head signed by the device key, anchor.ts),
 * manifest.json (sha256 + size of every other file) and signature.json (Ed25519 over the canonical manifest).
 *
 * The signature says "this device's key vouched for exactly these files". Not that the ledger is true:
 * the pack also carries the chain verdict and anchor so a reader can re-check against the ledger or an
 * anchor kept elsewhere (`compliance verify <dir> --ledger`). No raw prompts, tool inputs or tool outputs
 * are read; gate `reason`/`summary` text is excluded unless `content` is set, and then redacted.
 */
import { createHash, createPublicKey, sign, verify as edVerify } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "./canonical-json.ts";
import { deviceSigningKey, makeAnchor, parseAnchor, verifyAnchorSig, type Anchor } from "./anchor.ts";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { CATALOG, FRAMEWORKS, statusOf, type Framework, type Status } from "./compliance-catalog.ts";
import { collectEvidence, type Evidence, type Range } from "./compliance-evidence.ts";

export { FRAMEWORKS } from "./compliance-catalog.ts";
export { parseBound } from "./compliance-evidence.ts";
export type { Framework } from "./compliance-catalog.ts";

export type ControlResult = {
  id: string; title: string; text: string; paraphrase: boolean; source: string; status: Status; evidence: string[]; gaps: string[];
};

export type PackManifest = {
  v: 1;
  kind: "opengate-compliance-pack";
  framework: Framework;
  generatedAt: string;
  opengateVersion: string;
  period: { from: string | null; to: string | null };
  chain: { ok: boolean; events: number; headId: number | null; head: string | null };
  keyId: string;
  publicKey: string;
  files: Array<{ path: string; sha256: string; bytes: number }>;
};

export type Pack = { files: Map<string, string>; manifest: PackManifest; signature: PackSignature; controls: ControlResult[]; evidence: Evidence };
export type PackSignature = { v: 1; alg: "ed25519"; keyId: string; publicKey: string; manifestSha256: string; sig: string };

const sha256 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");
const MANIFEST = "manifest.json";
const SIGNATURE = "signature.json";

/** A CSV cell that a spreadsheet will not run as a formula. */
function cell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (head: string[], rows: unknown[][]): string => `${[head, ...rows].map((r) => r.map(cell).join(",")).join("\n")}\n`;

export function assessAll(framework: Framework, e: Evidence): ControlResult[] {
  return CATALOG[framework].controls.map((c) => {
    const a = c.assess(e);
    return { id: c.id, title: c.title, text: c.text, paraphrase: !!c.paraphrase, source: c.source, status: statusOf(a, c), evidence: a.evidence.map((x) => redact(x)), gaps: a.gaps.map((x) => redact(x)) };
  });
}

const BADGE: Record<Status, string> = { evidenced: "evidenced", partial: "partial", not_evidenced: "NOT EVIDENCED", not_applicable: "not applicable" };

function summaryMd(fw: Framework, e: Evidence, controls: ControlResult[], m: PackManifest, content: boolean): string {
  const def = CATALOG[fw];
  const L: string[] = [];
  const counts = (s: Status): number => controls.filter((c) => c.status === s).length;
  L.push(`# Evidence pack — ${def.name}`, "");
  L.push(`- Framework version: ${def.version}`);
  L.push(`- Generated: ${m.generatedAt} by opengate ${m.opengateVersion}`);
  L.push(`- Period: ${m.period.from ?? "start of ledger"} → ${m.period.to ?? "now"} (${e.period.events} events${e.period.firstTs ? `, first ${e.period.firstTs}, last ${e.period.lastTs}` : ""})`);
  L.push(`- Signed by device key ${m.keyId} (Ed25519); verify with \`opengate compliance verify <this directory>\``);
  L.push(`- Content: ${content ? "gate reason text included (redacted)" : "no raw prompts, tool inputs/outputs or gate free text (re-run with --content to add redacted gate reasons)"}`, "");
  L.push("## What this is, and is not", "");
  L.push("This is system-generated **evidence** from the opengate ledger, mapped to the controls below. It is not an attestation, a certificate or a legal opinion, and it does not say that anyone is compliant. A control with a listed gap is exactly that: something the ledger cannot show. Read the gaps.", "");
  for (const a of def.applicability) L.push(`- ${a}`);
  L.push("", "## Chain integrity", "");
  L.push(`- Hash chain: **${e.chain.ok ? "verified" : "NOT VERIFIED"}** over ${e.chain.events} events${e.chain.brokenAtId ? ` (breaks at #${e.chain.brokenAtId})` : ""}${e.chain.unverifiable ? `, ${e.chain.unverifiable} encrypted event(s) could not be checked without the key` : ""}`);
  L.push(`- Head: #${e.chain.headId ?? "-"} ${e.chain.head ?? ""}`);
  L.push(`- At-rest: ${e.chain.encryption}`);
  if (e.anchors.latest) {
    const a = e.anchors.latest;
    L.push(`- Latest stored anchor: head #${a.lastId} taken ${a.ts}${a.ageDays !== null ? ` (${a.ageDays < 1 ? `${Math.round(a.ageDays * 24)} h` : `${Math.round(a.ageDays)} d`} old)` : ""}, key ${a.keyId}: signature ${a.signatureValid ? "valid" : "INVALID"}, head ${a.headInChain ? "still in the chain" : "NOT in the chain"}${a.problems.length ? `; ${a.problems.join("; ")}` : ""}`);
  } else L.push("- Stored anchors: none (this pack's chain-anchor.json is the only signed head)");
  L.push(`- Anchor copies placed outside this machine: ${e.anchors.externalCopies}${e.anchors.externalCopies === 0 ? " — **not evidenced**: a chain rebuilt end-to-end would still verify" : ""}`);
  L.push("- Tamper-evident, not tamper-proof: the agent runs as the same user (docs/threat-model.md).", "");
  L.push("## Controls", "");
  L.push(`${counts("evidenced")} evidenced · ${counts("partial")} partial · ${counts("not_evidenced")} not evidenced · ${counts("not_applicable")} not applicable`, "");
  L.push("| Control | Title | Status |", "|---|---|---|");
  for (const c of controls) L.push(`| ${c.id} | ${c.title} | ${BADGE[c.status]} |`);
  L.push("");
  for (const c of controls) {
    L.push(`### ${c.id} — ${c.title}`, "", `> ${c.text}${c.paraphrase ? " *(paraphrase)*" : ""}`, "", `Source: ${c.source}`, "", `Status: **${BADGE[c.status]}**`, "");
    if (c.evidence.length) { L.push("Evidence:"); for (const x of c.evidence) L.push(`- ${x}`); L.push(""); } else L.push("Evidence: none in this period.", "");
    if (c.gaps.length) { L.push("Not evidenced / limits:"); for (const x of c.gaps) L.push(`- ${x}`); L.push(""); }
  }
  L.push("## Decisions in the period", "");
  if (e.gate.total === 0) L.push("No gate decisions in the period.", "");
  else {
    L.push(`${e.gate.total} gate decisions: ${e.gate.byDecision.map((d) => `${d.key} ${d.n}`).join(", ")}. Halted-by-operator denials: ${e.gate.halted}. Secret-lockdown denials: ${e.gate.secretLockdown}. Fail-closed (timeout/unavailable): ${e.gate.failClosed}. Unreadable receipts: ${e.gate.unreadable}.`, "");
    L.push("| Harness / agent | Decision | Count |", "|---|---|---|");
    for (const r of e.gate.byAgentDecision.slice(0, 20)) L.push(`| ${r.agent} | ${r.decision} | ${r.n} |`);
    L.push("", "Full breakdown by tool in gate-decisions.csv.", "");
  }
  L.push("## Approvals", "");
  const ap = e.approvals;
  L.push(`${ap.requested} remote approval request(s): ${ap.approved} approved, ${ap.denied} denied, ${ap.unmatchedRequests} without an answer. Latency (request → answer, n=${ap.latency.n}): p50 ${ap.latency.p50 ?? "-"} ms, p95 ${ap.latency.p95 ?? "-"} ms, max ${ap.latency.max ?? "-"} ms. Channels: ${ap.byChannel.map((c) => `${c.key} ${c.n}`).join(", ") || "-"}.`);
  L.push(`Escalations seen by the gate: ${e.gate.asks} (allowed ${e.gate.asksApproved}, denied ${e.gate.asksDenied}, left pending ${e.gate.asksPending}).`);
  L.push(`**Approver identity:** ${ap.approverIdentity}.`, "");
  L.push("## Policy changes", "");
  if (e.policy.changes.length === 0) L.push("No PolicyChanged receipt in the period (a policy edited before receipts existed, or while the gate did not run, leaves none).", "");
  else {
    L.push("| # | When | Scope | Path | From → to | Loosened | Tightened | Actor / via |", "|---|---|---|---|---|---|---|---|");
    for (const c of e.policy.changes.slice(0, 40)) L.push(`| ${c.id} | ${c.ts} | ${c.scope} | ${c.path} | ${c.from ?? "(none)"} → ${c.to} | ${c.loosened} | ${c.tightened} | ${c.actor} / ${c.via} |`);
    L.push("");
  }
  L.push("## Halt, MCP, sync, backup", "");
  L.push(`- Kill switch: set ${e.halt.sets.length}×, lifted ${e.halt.clears.length}×`);
  L.push(`- MCP: ${e.mcp.pinned.length} server pin(s), ${e.mcp.changed.length} manifest drift(s), ${e.mcp.accepted.length} acceptance(s), ${e.mcp.descriptionFlags.length} description flag(s), ${e.mcp.outputFlags} output flag(s)`);
  L.push(`- Sync: ${e.sync.runs} run(s), ${e.sync.runsWithProblems} with problems${e.sync.lastRunTs ? `, last ${e.sync.lastRunTs}` : ""}; ${e.sync.paired} device pairing(s)`);
  L.push(`- Backup: ${e.backup.made} made, ${e.backup.verified} verified (${e.backup.verifiedFailed} failed), ${e.backup.uploaded} uploaded, ${e.backup.failed} failed, ${e.backup.restored} restored`);
  L.push(`- Retention: this ledger spans ${e.retention.spanDays ?? "-"} days (${e.retention.oldestTs ?? "-"} → ${e.retention.newestTs ?? "-"}); that is what exists now, not a retention guarantee`, "");
  L.push("## Files", "");
  L.push("| File | sha256 | Bytes |", "|---|---|---|");
  for (const f of m.files) L.push(`| ${f.path} | ${f.sha256.slice(0, 16)}… | ${f.bytes} |`);
  L.push("", "(summary.md itself is listed in manifest.json with the digest of the text before this table.)", "");
  return L.join("\n");
}

export type BuildOpts = { framework: Framework; range?: Range; content?: boolean; version?: string; now?: Date };

export function buildPack(ledger: Ledger, home: string, o: BuildOpts): Pack {
  if (!FRAMEWORKS.includes(o.framework)) throw new Error(`unknown framework '${o.framework}' (one of ${FRAMEWORKS.join(", ")})`);
  const range = o.range ?? { from: null, to: null };
  if (range.from && range.to && range.from > range.to) throw new Error("--from is after --to");
  const now = o.now ?? new Date();
  const evidence = collectEvidence(ledger, home, range, { content: !!o.content, now: now.getTime() });
  const controls = assessAll(o.framework, evidence);
  const key = deviceSigningKey(home);
  const files = new Map<string, string>();
  const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

  files.set("evidence.json", json({ framework: o.framework, def: { name: CATALOG[o.framework].name, version: CATALOG[o.framework].version, sources: CATALOG[o.framework].sources, applicability: CATALOG[o.framework].applicability }, controls, evidence }));
  files.set("controls.csv", csv(["control", "title", "status", "evidence", "not_evidenced_or_limits", "source"], controls.map((c) => [c.id, c.title, c.status, c.evidence.join(" | "), c.gaps.join(" | "), c.source])));
  const g = evidence.gate;
  files.set("gate-decisions.csv", csv(["kind", "name", "decision", "count"], [
    ...g.byToolDecision.map((r) => ["tool", r.tool, r.decision, r.n]),
    ...g.byAgentDecision.map((r) => ["agent", r.agent, r.decision, r.n]),
  ]));
  files.set("approvals.csv", csv(["request_event", "decision_event", "requested_at", "channel", "tool", "decision", "latency_ms"], evidence.approvals.rows.map((r) => [r.requestId, r.decisionId, r.ts, r.channel, r.tool, r.decision, r.latencyMs])));
  files.set("policy-changes.csv", csv(["event", "ts", "scope", "path", "from_sha256_prefix", "to_sha256_prefix", "first", "loosened", "tightened", "actor", "via"], evidence.policy.changes.map((c) => [c.id, c.ts, c.scope, c.path, c.from, c.to, c.first, c.loosened, c.tightened, c.actor, c.via])));
  if (o.content) files.set("denials.csv", csv(["event", "ts", "agent", "tool", "reason"], (evidence.gate.denials ?? []).map((d) => [d.id, d.ts, d.agent, d.tool, d.reason])));
  const ev = [...evidence.halt.sets, ...evidence.halt.clears, ...evidence.mcp.pinned, ...evidence.mcp.changed, ...evidence.mcp.accepted, ...evidence.mcp.descriptionFlags].sort((a, b) => a.id - b.id);
  files.set("events.csv", csv(["event", "ts", "type", "agent", "tool", "detail"], ev.map((r) => [r.id, r.ts, r.type, r.agent, r.tool, r.detail])));

  let anchor: Anchor | null = null;
  if (evidence.chain.headId !== null) {
    anchor = makeAnchor(ledger, home, now);
    files.set("chain-anchor.json", json(anchor));
  }

  const m0: Omit<PackManifest, "files"> = {
    v: 1, kind: "opengate-compliance-pack", framework: o.framework, generatedAt: now.toISOString(), opengateVersion: o.version ?? "unknown",
    period: { from: range.from, to: range.to },
    chain: { ok: evidence.chain.ok, events: evidence.chain.events, headId: evidence.chain.headId, head: evidence.chain.head },
    keyId: key.keyId, publicKey: key.publicKey,
  };
  // summary.md lists the other files' digests, so it is written last and listed by its own digest.
  const others = [...files.entries()].map(([path, text]) => ({ path, sha256: sha256(text), bytes: Buffer.byteLength(text) })).sort((a, b) => a.path.localeCompare(b.path));
  const draft = summaryMd(o.framework, evidence, controls, { ...m0, files: others }, !!o.content);
  files.set("summary.md", draft);
  const all = [...files.entries()].map(([path, text]) => ({ path, sha256: sha256(text), bytes: Buffer.byteLength(text) })).sort((a, b) => a.path.localeCompare(b.path));
  const manifest: PackManifest = { ...m0, files: all };
  const manifestText = json(manifest);
  const signature: PackSignature = {
    v: 1, alg: "ed25519", keyId: key.keyId, publicKey: key.publicKey, manifestSha256: sha256(manifestText),
    sig: sign(null, Buffer.from(canonicalJson(manifest)), key.privateKey).toString("base64"),
  };
  files.set(MANIFEST, manifestText);
  files.set(SIGNATURE, json(signature));
  return { files, manifest, signature, controls, evidence };
}

export function writePack(pack: Pack, outDir: string): string[] {
  const dir = resolve(outDir);
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} is not empty: a pack goes in a fresh directory`);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const [name, text] of pack.files) { writeFileSync(join(dir, name), text, { mode: 0o600 }); written.push(name); }
  return written.sort();
}

export type VerifyReport = { ok: boolean; lines: string[]; problems: string[]; framework?: Framework; keyId?: string };

/** Re-derive every digest, check the signature, and (with `ledger`) that the pack's chain head is in that ledger. */
export function verifyPack(dir: string, o: { expectPublicKey?: string; ledger?: Ledger } = {}): VerifyReport {
  const lines: string[] = []; const problems: string[] = [];
  const root = resolve(dir);
  let manifestText: string; let manifest: PackManifest; let sig: PackSignature;
  try {
    manifestText = readFileSync(join(root, MANIFEST), "utf8");
    manifest = JSON.parse(manifestText) as PackManifest;
    sig = JSON.parse(readFileSync(join(root, SIGNATURE), "utf8")) as PackSignature;
  } catch (err) { return { ok: false, lines, problems: [`cannot read manifest.json / signature.json: ${redact(err instanceof Error ? err.message : String(err))}`] }; }
  if (manifest.kind !== "opengate-compliance-pack" || manifest.v !== 1 || !Array.isArray(manifest.files)) return { ok: false, lines, problems: ["not an opengate compliance pack manifest"] };

  let sigOk = false;
  try {
    const pub = createPublicKey({ key: Buffer.from(sig.publicKey, "base64"), format: "der", type: "spki" });
    sigOk = pub.asymmetricKeyType === "ed25519" && edVerify(null, Buffer.from(canonicalJson(manifest)), pub, Buffer.from(sig.sig, "base64"));
  } catch { sigOk = false; }
  if (!sigOk) problems.push("the signature does not verify (manifest edited, or not signed by the key it names)");
  else lines.push(`signature valid, key ${sig.keyId}`);
  if (sig.publicKey !== manifest.publicKey || sig.keyId !== manifest.keyId) problems.push("signature.json and manifest.json name different keys");
  if (sig.manifestSha256 !== sha256(manifestText)) problems.push("manifest.json bytes differ from the signed manifest digest (reformatted or edited)");
  if (o.expectPublicKey) {
    if (o.expectPublicKey !== sig.publicKey) problems.push(`signed by a different key (${sig.keyId}) than the one you named`);
    else lines.push("signer is the key you named");
  } else lines.push("signer not pinned: pass --pubkey <file|base64> to name the expected key (otherwise a re-signed pack would pass)");

  const listed = new Set<string>();
  for (const f of manifest.files) {
    if (!/^[A-Za-z0-9._-]+$/.test(f.path)) { problems.push(`unsafe path in manifest: ${redact(f.path)}`); continue; }
    listed.add(f.path);
    let b: Buffer;
    try { b = readFileSync(join(root, f.path)); } catch { problems.push(`${f.path}: listed but missing`); continue; }
    if (sha256(b) !== f.sha256 || b.length !== f.bytes) problems.push(`${f.path}: content differs from the manifest (edited after export)`);
  }
  for (const n of readdirSync(root)) if (n !== MANIFEST && n !== SIGNATURE && !listed.has(n)) problems.push(`${n}: present but not listed in the manifest`);
  if (!problems.some((p) => /differs|missing|not listed/.test(p))) lines.push(`${manifest.files.length} files match their digests`);

  const anchorPath = join(root, "chain-anchor.json");
  if (existsSync(anchorPath) && statSync(anchorPath).isFile()) {
    try {
      const a = parseAnchor(readFileSync(anchorPath, "utf8"));
      if (!verifyAnchorSig(a)) problems.push("chain-anchor.json: signature does not verify");
      else lines.push(`chain anchor signature valid (head #${a.lastId}, key ${a.keyId})`);
      if (a.publicKey !== manifest.publicKey) problems.push("chain-anchor.json is signed by a different key than the manifest");
      if (a.head !== manifest.chain.head || a.lastId !== manifest.chain.headId) problems.push("chain-anchor.json head differs from the manifest's chain head");
      if (o.ledger) {
        const row = o.ledger.database.prepare("SELECT hash FROM events WHERE id = ?").get(a.lastId) as { hash: string } | undefined;
        if (!row) problems.push(`ledger check: event #${a.lastId} is missing from this ledger`);
        else if (row.hash !== a.head) problems.push(`ledger check: event #${a.lastId} has a different hash — history up to it was rewritten`);
        else lines.push(`ledger check: pack head #${a.lastId} is still event #${a.lastId} of this ledger`);
        const v = o.ledger.verify();
        if (!v.ok) problems.push(`ledger check: this ledger's own chain does not verify (${v.brokenAtId ? `breaks at #${v.brokenAtId}` : `${v.unverifiable} unverifiable`})`);
      }
    } catch (err) { problems.push(`chain-anchor.json unreadable: ${redact(err instanceof Error ? err.message : String(err))}`); }
  } else if (manifest.chain.headId !== null) problems.push("chain-anchor.json is missing though the ledger had events");
  if (!manifest.chain.ok) lines.push("note: the pack records that the ledger's chain did NOT verify at export time");
  return { ok: problems.length === 0, lines, problems, framework: manifest.framework, keyId: sig.keyId };
}

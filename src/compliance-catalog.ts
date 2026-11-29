/**
 * The control catalogues behind `opengate compliance export` (ADR-026).
 *
 * Each entry quotes (or, where marked, paraphrases) the control text with its source, then says which
 * ledger evidence bears on it and — always — what the ledger cannot show. A control is `evidenced` only
 * when there is receipt-backed evidence AND no stated gap; `partial` when both exist; `not_evidenced`
 * when the period holds no receipts for it. Nothing here says "compliant": these are evidence maps for a
 * human assessor, not an attestation.
 *
 * Texts read 2026-11-02 (see `sources`). OWASP one-liners come from OWASP's launch post and a secondary
 * summary (Auth0); the primary PDF was not read in full.
 */
import type { Evidence } from "./compliance-evidence.ts";

export type Framework = "owasp-asi" | "soc2" | "ai-act-art12";
export const FRAMEWORKS: readonly Framework[] = ["owasp-asi", "soc2", "ai-act-art12"];

export type Status = "evidenced" | "partial" | "not_evidenced" | "not_applicable";

export type Control = {
  id: string;
  title: string;
  /** The control text, quoted unless `paraphrase`. */
  text: string;
  paraphrase?: boolean;
  /** The control does not apply to this kind of system; listed so it is not silently skipped. */
  notApplicable?: boolean;
  source: string;
  assess: (e: Evidence) => { evidence: string[]; gaps: string[] };
};

export type FrameworkDef = {
  id: Framework;
  name: string;
  version: string;
  /** What the framework is and is not, and from when it applies. Stated, not hedged away. */
  applicability: string[];
  sources: Array<{ url: string; read: string; note: string }>;
  controls: Control[];
};

const n = (x: number, one: string, many = `${one}s`): string => `${x} ${x === 1 ? one : many}`;
const top = (xs: Array<{ key: string; n: number }>, k = 3): string => xs.slice(0, k).map((x) => `${x.key} ${x.n}`).join(", ");

const gateLine = (e: Evidence): string[] => e.gate.total === 0 ? [] : [
  `${n(e.gate.total, "gate decision")} in the period (${top(e.gate.byDecision, 4)}); by tool: ${top(e.gate.byTool)}`,
];
const chainLine = (e: Evidence): string[] => [
  e.chain.ok ? `hash chain verified over ${e.chain.events} events (head #${e.chain.headId})` : `hash chain NOT verified: broken at #${e.chain.brokenAtId ?? "-"}, ${e.chain.unverifiable} unverifiable`,
];
const TAMPER = "tamper-evident, not tamper-proof: the agent runs as the same user, so a local attacker can rewrite the whole chain unless a signed anchor was moved off this machine";
const anchorGap = (e: Evidence): string[] => e.anchors.externalCopies === 0 ? ["no anchor copy was placed outside this machine in the period (opengate anchor --file/--git); a rebuilt chain would verify"] : [];

const OWASP_URL = "https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/";

const OWASP: Control[] = [
  {
    id: "ASI01", title: "Agent Goal Hijack", source: OWASP_URL, paraphrase: true,
    text: "An attacker tricks the agent into changing its main goal or following new, hidden instructions (OWASP launch post: hidden prompts turned copilots into silent exfiltration engines).",
    assess: (e) => ({
      evidence: [...gateLine(e), ...(e.mcp.outputFlags ? [`${n(e.mcp.outputFlags, "agent-addressed tool output")} flagged (OutputFlagged)`] : []), ...(e.mcp.taintRedacted ? [`${n(e.mcp.taintRedacted, "tainted value")} redacted (TaintRedacted)`] : [])],
      gaps: ["goal changes are not detected: the ledger records what the agent did, not what it was asked", "no prompt-injection filter on content the agent reads (only MCP tool results and descriptions are screened, as flags, never blocks)"],
    }),
  },
  {
    id: "ASI02", title: "Tool Misuse & Exploitation", source: OWASP_URL, paraphrase: true,
    text: "An agent applies a legitimate tool in an unsafe or unintended way, leading to data exfiltration or workflow hijacking.",
    assess: (e) => ({
      evidence: [...gateLine(e), ...(e.gate.rateLimited ? [`${n(e.gate.rateLimited, "decision")} shaped by a tool rate limit`] : []), ...(e.policy.changes.length ? [`${n(e.policy.changes.length, "policy change")} receipted (PolicyChanged)`] : [])],
      gaps: ["gate is a hook the agent's harness calls; a harness that does not call it, or an action taken outside the hooked tools, is not decided", "decisions are rule-based (and optionally model-judged); a misuse no rule describes is allowed"],
    }),
  },
  {
    id: "ASI03", title: "Identity & Privilege Abuse", source: OWASP_URL, paraphrase: true,
    text: "An agent borrows too much power or uses old credentials to perform actions it shouldn't be allowed to do.",
    assess: (e) => ({
      evidence: [
        ...(e.agents.length ? [`${n(e.agents.length, "agent identity", "agent identities")} seen: ${e.agents.slice(0, 5).map((a) => a.agent).join(", ")}`] : []),
        ...(e.gate.secretLockdown ? [`${n(e.gate.secretLockdown, "call")} denied by secret lockdown`] : []),
        ...(e.gate.byAgentDecision.length ? [`decisions are recorded per agent identity (${e.gate.byAgentDecision.length} agent/decision pairs)`] : []),
      ],
      gaps: ["agent identity comes from the environment the agent runs in; an agent that can write its own environment can impersonate another (ADR-024)", "no credential lifetime or rotation evidence: opengate does not issue agent credentials", ...(e.gate.secretLockdown === 0 ? ["no secret-lockdown denial in the period (lockdown is opt-in; zero may mean it is off, not that nothing was attempted)"] : [])],
    }),
  },
  {
    id: "ASI04", title: "Agentic Supply Chain Vulnerabilities", source: OWASP_URL, paraphrase: true,
    text: "Risks coming from third-party agents, tools, or prompt templates that may be malicious or tampered with at runtime (OWASP launch post cites the GitHub MCP exploit).",
    assess: (e) => ({
      evidence: [
        ...(e.mcp.pinned.length ? [`${n(e.mcp.pinned.length, "MCP server")} first pinned (McpToolPinned)`] : []),
        ...(e.mcp.changed.length ? [`${n(e.mcp.changed.length, "tool-manifest drift")} observed (McpToolManifestChanged), ${e.mcp.accepted.length} accepted by an operator`] : []),
        ...(e.mcp.descriptionFlags.length ? [`${n(e.mcp.descriptionFlags.length, "tool description")} flagged for injection markers`] : []),
      ],
      gaps: ["only MCP tool definitions are pinned; npm/pip packages, skills, plugins and prompt templates are not hashed or signed", "a pin proves the definition did not change, not that the first one was benign", "no SBOM / AIBOM is produced"],
    }),
  },
  {
    id: "ASI05", title: "Unexpected Code Execution (RCE)", source: OWASP_URL, paraphrase: true,
    text: "The agent generates and runs a command that lets an attacker take over the server or system.",
    assess: (e) => {
      const bash = e.gate.byToolDecision.filter((r) => /^(Bash|shell|run_shell_command|exec)/i.test(r.tool));
      const sum = (d: string): number => bash.filter((r) => r.decision === d).reduce((s, r) => s + r.n, 0);
      return {
        evidence: [...(bash.length ? [`shell calls: allow ${sum("allow")}, ask ${sum("ask")}, deny ${sum("deny")}`] : []), ...(e.gate.checkpointed ? [`${n(e.gate.checkpointed, "call")} preceded by a checkpoint copy`] : [])],
        gaps: ["no sandbox: allowed commands run with the user's rights; opengate decides and records, it does not contain", "command parsing is best-effort (obfuscated shell can be misread)"],
      };
    },
  },
  {
    id: "ASI06", title: "Memory & Context Poisoning", source: OWASP_URL, paraphrase: true,
    text: "Bad data is planted in the agent's memory, causing it to make biased or unsafe decisions later on.",
    assess: (e) => ({
      evidence: [...(e.memory.distillRuns ? [`${n(e.memory.distillRuns, "memory distillation run")} receipted; ${e.memory.factsSuperseded} facts superseded, ${e.memory.factsCorrected} corrected (each fact keeps its source events)`] : [])],
      gaps: ["recall and distillation output is not scanned for injected instructions", "provenance shows where a fact came from, not that the source was trustworthy"],
    }),
  },
  {
    id: "ASI07", title: "Insecure Inter-Agent Communication", source: OWASP_URL, paraphrase: true,
    text: "Exchanges between agents that lack proper authentication or integrity, allowing spoofing or message interception.",
    assess: (e) => ({
      evidence: [...(e.handoffs.sent || e.handoffs.denied ? [`handoffs: ${e.handoffs.sent} sent, ${e.handoffs.acked} acknowledged, ${e.handoffs.denied} denied by the matrix`] : [])],
      gaps: ["handoffs between agents on one host are receipted; opengate does not authenticate or encrypt agent-to-agent protocols (A2A, ACP beyond the proxy's own decisions)", "sender identity is environment-derived (see ASI03)"],
    }),
  },
  {
    id: "ASI08", title: "Cascading Failures", source: OWASP_URL, paraphrase: true,
    text: "A single fault propagates and amplifies across autonomous agent networks, leading to system-wide impact.",
    assess: (e) => ({
      evidence: [
        ...(e.gate.rateLimited ? [`${n(e.gate.rateLimited, "decision")} limited by a rate bucket`] : []),
        ...(e.halt.sets.length ? [`kill switch used ${e.halt.sets.length}× (HaltSet), lifted ${e.halt.clears.length}×`] : []),
        ...(e.gate.failClosed ? [`${n(e.gate.failClosed, "decision")} fail-closed (gate timeout/unavailable)`] : []),
      ],
      gaps: ["no circuit breaker that halts on its own: halt is an operator verb", "no evidence about agents on other hosts beyond what sync brings in"],
    }),
  },
  {
    id: "ASI09", title: "Human-Agent Trust Exploitation", source: OWASP_URL, paraphrase: true,
    text: "Exploiting the anthropomorphism and persuasive nature of agents to manipulate human users into unsafe actions (mitigation named by OWASP-derived guidance: human confirmation for risky actions and immutable audit logs of agent recommendations and actions).",
    assess: (e) => ({
      evidence: [
        ...(e.approvals.requested || e.gate.asks ? [`${n(e.gate.asks, "action")} escalated to a human; ${e.approvals.approved} approved, ${e.approvals.denied} denied, ${e.approvals.unmatchedRequests} unanswered (remote channels)`] : []),
        ...(e.approvals.latency.n ? [`approval latency p50 ${e.approvals.latency.p50} ms, p95 ${e.approvals.latency.p95} ms`] : []),
      ],
      gaps: ["the ledger shows that a human answered, not that they understood the request: the approval text is generated from the call, not independently verified", e.approvals.approverIdentity, "approvals can be wrong; no measure of approval-fatigue is computed"],
    }),
  },
  {
    id: "ASI10", title: "Rogue Agents", source: OWASP_URL, paraphrase: true,
    text: "Compromised agents that deviate from their intended scope, acting harmfully or pursuing hidden, deceptive goals.",
    assess: (e) => ({
      evidence: [
        ...chainLine(e),
        ...(e.anchors.latest ? [`latest signed chain anchor #${e.anchors.latest.lastId} (${e.anchors.latest.signatureValid ? "signature valid" : "SIGNATURE INVALID"}, ${e.anchors.latest.headInChain ? "head still in chain" : "HEAD NOT IN CHAIN"})`] : []),
        ...(e.halt.sets.length ? [`kill switch used ${e.halt.sets.length}×`] : []),
      ],
      gaps: [TAMPER, ...anchorGap(e), "no behavioural baseline or anomaly detection: deviation is found by a human reading the ledger"],
    }),
  },
];

const AICPA_URL = "https://www.aicpa-cima.com/resources/download/2017-trust-services-criteria-with-revised-points-of-focus-2022";
const OPENLANE = "https://docs.theopenlane.io/docs/platform/standards/soc2/controls/security/";
const SOC2: Control[] = [
  {
    id: "CC6.1", title: "Logical access security", source: `${AICPA_URL} ; text via ${OPENLANE}cc6_1`,
    text: "The entity implements logical access security software, infrastructure, and architectures over protected information assets to protect them from security events to meet the entity's objectives. Points of focus include: restricts logical access … through the use of access control software, rule sets, and standard configuration hardening processes; identifies and authenticates persons, infrastructure, and software prior to accessing information assets.",
    assess: (e) => ({
      evidence: [...gateLine(e), ...(e.gate.secretLockdown ? [`${n(e.gate.secretLockdown, "call")} denied by secret lockdown`] : [])],
      gaps: ["covers what AI coding agents may do on the machine, not logical access to the entity's systems in general", "no user authentication evidence: the agent acts as the logged-in user"],
    }),
  },
  {
    id: "CC6.3", title: "Authorizes, modifies, or removes access (least privilege)", source: `${AICPA_URL} ; text via ${OPENLANE}cc6_3`,
    text: "The entity authorizes, modifies, or removes access to data, software, functions, and other protected information assets based on roles, responsibilities, or the system design and changes, giving consideration to the concepts of least privilege and segregation of duties, to meet the entity's objectives. Points of focus: creates or modifies access based on authorization from the asset's owner; removes access when no longer required; uses access control structures; reviews access roles and rules periodically.",
    assess: (e) => ({
      evidence: [
        ...(e.policy.changes.length ? [`${n(e.policy.changes.length, "policy change")} receipted: ${e.policy.loosened} loosening(s), ${e.policy.tightened} tightening(s), ${e.policy.outOfBand} out-of-band`] : []),
        ...(e.sync.teamEvents ? [`${n(e.sync.teamEvents, "team membership/role event")}`] : []),
      ],
      gaps: ["no periodic access review is recorded: a review would have to be a note or report the operator writes", "policy changes show who/what path changed a rule file, not that the owner authorized it"],
    }),
  },
  {
    id: "CC7.1", title: "Detects configuration changes and new vulnerabilities", source: `${AICPA_URL} ; text via ${OPENLANE}cc7_1`,
    text: "To meet its objectives, the entity uses detection and monitoring procedures to identify (1) changes to configurations that result in the introduction of new vulnerabilities, and (2) susceptibilities to newly discovered vulnerabilities. Points of focus include: implements change-detection mechanisms (for example, file integrity monitoring tools) to alert personnel to unauthorized modifications of critical system files, configuration files, or content files.",
    assess: (e) => ({
      evidence: [
        ...(e.policy.changes.length ? [`${n(e.policy.changes.length, "policy file change")} detected by hash (PolicyChanged), ${e.policy.outOfBand} not announced by opengate itself`] : []),
        ...(e.mcp.changed.length ? [`${n(e.mcp.changed.length, "MCP tool-definition drift")} detected`] : []),
      ],
      gaps: ["only opengate's own policy files and pinned MCP definitions are watched; other configuration (OS, CI, dependency manifests) is out of scope — `opengate scan` lists agent-risk configuration in a repository", "no vulnerability scanning of software dependencies"],
    }),
  },
  {
    id: "CC7.2", title: "Monitors system components for anomalies", source: `${AICPA_URL} ; text via ${OPENLANE}cc7_2`,
    text: "The entity monitors system components and the operation of those components for anomalies that are indicative of malicious acts, natural disasters, and errors affecting the entity's ability to meet its objectives; anomalies are analyzed to determine whether they represent security events. Points of focus: implements detection policies, procedures, and tools (… logging of unusual system activities); designs detection measures; implements filters to analyze anomalies; monitors detection tools for effective operation.",
    assess: (e) => ({
      evidence: [
        ...chainLine(e), ...gateLine(e),
        ...(e.mcp.descriptionFlags.length || e.mcp.outputFlags ? [`flags raised: ${e.mcp.descriptionFlags.length} tool description(s), ${e.mcp.outputFlags} tool output(s)`] : []),
        `${n(e.period.events, "event")} recorded in the period across ${n(e.agents.length, "agent identity", "agent identities")} and ${n(e.sessions, "session")}`,
      ],
      gaps: ["no alerting on its own: flags and denials are recorded; a person or another tool must read them (a push channel exists for approvals only)", "detection of anomalous behaviour is rule-based; no statistical baseline", TAMPER],
    }),
  },
  {
    id: "CC7.3", title: "Evaluates security events", source: `${AICPA_URL} ; text via ${OPENLANE}cc7_3`,
    text: "The entity evaluates security events to determine whether they could or have resulted in a failure of the entity to meet its objectives (security incidents) and, if so, takes actions to prevent or address such failures. Points of focus: communicates and reviews detected security events; develops and implements procedures to analyze security incidents.",
    assess: (e) => ({
      evidence: [
        ...(e.gate.byDecision.some((d) => d.key === "deny") ? [`denied calls are receipted with the rule that denied them (${n(e.gate.byDecision.find((d) => d.key === "deny")!.n, "denial")})`] : []),
        ...(e.approvals.requested || e.gate.asks ? [`${n(e.gate.asks, "event")} evaluated by a human before proceeding (${e.approvals.approved} approved, ${e.approvals.denied} denied)`] : []),
      ],
      gaps: ["the evaluation of an incident (was it an incident?) is a human judgement the ledger does not hold unless written as a note", "no incident register: opengate does not classify events as incidents"],
    }),
  },
  {
    id: "CC7.4", title: "Responds to security incidents", source: `${AICPA_URL} ; text via ${OPENLANE}cc7_4`,
    text: "The entity responds to identified security incidents by executing a defined incident response program to understand, contain, remediate, and communicate security incidents, as appropriate. Points of focus include: contains and responds to security incidents that actively threaten entity objectives; mitigates ongoing security incidents; restores operations.",
    assess: (e) => ({
      evidence: [
        ...(e.halt.sets.length ? [`containment: kill switch set ${e.halt.sets.length}×, lifted ${e.halt.clears.length}× (HaltSet/HaltCleared, with who and until when)`] : []),
        ...(e.backup.restored ? [`recovery: ${n(e.backup.restored, "backup restore")} receipted`] : []),
        ...(e.mcp.accepted.length ? [`${n(e.mcp.accepted.length, "MCP pin acceptance")} after drift`] : []),
      ],
      gaps: ["no incident response plan, roles or communication log: those live outside the tool", "containment is the halt verb on this host and, if sync is configured, other paired devices at their next sync — not an organisation-wide control"],
    }),
  },
  {
    id: "CC8.1", title: "Manages changes (authorize, approve, implement)", source: `${AICPA_URL} ; text via ${OPENLANE}cc8_1`,
    text: "The entity authorizes, designs, develops or acquires, configures, documents, tests, approves, and implements changes to infrastructure, data, software, and procedures to meet its objectives. Points of focus include: authorizes changes; … tests system changes prior to implementation; manages changes … configuration parameters.",
    assess: (e) => ({
      evidence: [
        ...(e.approvals.requested || e.gate.asks ? [`${n(e.gate.asks, "agent action")} held for explicit human approval; ${e.approvals.approved} approved, ${e.approvals.denied} denied; channels: ${top(e.approvals.byChannel, 5) || "terminal/session"}`] : []),
        ...(e.approvals.latency.n ? [`approval latency p50 ${e.approvals.latency.p50} ms, p95 ${e.approvals.latency.p95} ms, max ${e.approvals.latency.max} ms`] : []),
        ...(e.policy.changes.length ? [`${n(e.policy.changes.length, "change")} to the rules that gate changes, each with before/after hash`] : []),
        ...(e.gate.checkpointed ? [`${n(e.gate.checkpointed, "change")} preceded by a restorable checkpoint`] : []),
      ],
      gaps: ["opengate approves individual agent tool calls; it is not a change-management system (no ticket, no test evidence, no separate reviewer)", e.approvals.approverIdentity, "segregation of duties between requester and approver is not enforced: the approver may be the same person running the agent"],
    }),
  },
];

const AIACT_ART12 = "https://artificialintelligenceact.eu/article/12/";
const AIACT_DESK = "https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-12";
const AIACT_LOG = "https://lawgent.se/ai-act-logging-record-keeping-article-12";
const AIACT: Control[] = [
  {
    id: "Art.12(1)", title: "Automatic recording of events", source: `${AIACT_DESK} ; ${AIACT_ART12}`,
    text: "High-risk AI systems shall technically allow for the automatic recording of events (logs) over the lifetime of the system.",
    assess: (e) => ({
      evidence: [...chainLine(e), `${n(e.period.events, "event")} recorded automatically by harness hooks in the period, first ${e.period.firstTs ?? "-"}, last ${e.period.lastTs ?? "-"}`],
      gaps: ["Art. 12(1) is a design duty on the provider of the high-risk AI system; opengate is a recorder beside an AI coding agent, not that system's provider", "coverage is the hooked tools of the supported harnesses; actions a harness does not hook are absent", TAMPER],
    }),
  },
  {
    id: "Art.12(2)(a)", title: "Events relevant to identifying risk situations or substantial modification", source: `${AIACT_DESK}`,
    text: "In order to ensure a level of traceability of the functioning of a high-risk AI system that is appropriate to the intended purpose of the system, logging capabilities shall enable the recording of events relevant for: (a) identifying situations that may result in the high-risk AI system presenting a risk within the meaning of Article 79(1) or in a substantial modification;",
    assess: (e) => ({
      evidence: [
        ...gateLine(e),
        ...(e.mcp.descriptionFlags.length || e.mcp.outputFlags ? [`flags: ${e.mcp.descriptionFlags.length} tool description(s), ${e.mcp.outputFlags} output(s)`] : []),
        ...(e.policy.changes.length ? [`${n(e.policy.changes.length, "policy change")} (${e.policy.loosened} loosening) with before/after hash`] : []),
        ...(e.mcp.changed.length ? [`${n(e.mcp.changed.length, "tool-definition drift")}`] : []),
      ],
      gaps: ["which events matter for a given system's risk (Art. 79(1)) is the provider's analysis; this pack lists what opengate records, it does not decide relevance", "model or system version changes are not recorded (the harness's model is not in the receipts)"],
    }),
  },
  {
    id: "Art.12(2)(b)", title: "Events that facilitate post-market monitoring (Art. 72)", source: `${AIACT_DESK}`,
    text: "… (b) facilitating the post-market monitoring referred to in Article 72;",
    assess: (e) => ({
      evidence: [...gateLine(e), ...(e.agents.length ? [`per-agent activity: ${e.agents.slice(0, 5).map((a) => `${a.agent} ${a.events}`).join(", ")}`] : [])],
      gaps: ["post-market monitoring is the provider's plan; the ledger is raw material for it, not the plan", "no incident or complaint register"],
    }),
  },
  {
    id: "Art.12(2)(c)", title: "Events for monitoring operation by the deployer (Art. 26(5))", source: `${AIACT_DESK}`,
    text: "… (c) monitoring the operation of high-risk AI systems referred to in Article 26(5).",
    assess: (e) => ({
      evidence: [
        ...(e.approvals.requested || e.gate.asks ? [`human oversight actions: ${e.approvals.approved} approved, ${e.approvals.denied} denied, latency p50 ${e.approvals.latency.p50 ?? "-"} ms`] : []),
        ...(e.halt.sets.length ? [`${n(e.halt.sets.length, "operator halt")} (suspending use)`] : []),
      ],
      gaps: [e.approvals.approverIdentity, "Art. 26(5) duties (inform provider/authorities of risks or serious incidents) are organisational; no notification is recorded"],
    }),
  },
  {
    id: "Art.12(3)", notApplicable: true, title: "Minimum logging for Annex III point 1(a) systems", source: `${AIACT_DESK}`,
    text: "For high-risk AI systems referred to in point 1 (a), of Annex III, the logging capabilities shall provide, at a minimum: (a) recording of the period of each use of the system …; (b) the reference database against which input data has been checked …; (c) the input data for which the search has led to a match; (d) the identification of the natural persons involved in the verification of the results, as referred to in Article 14(5).",
    assess: () => ({
      evidence: [],
      gaps: ["not applicable: Art. 12(3) concerns remote biometric identification (Annex III point 1(a)); an AI coding agent is not such a system", "listed so the pack does not silently skip it"],
    }),
  },
  {
    id: "Art.19(1)", title: "Providers keep the logs (≥ 6 months)", source: `${AIACT_LOG}`,
    text: "Providers of high-risk AI systems shall keep the logs referred to in Article 12(1), automatically generated by their high-risk AI systems, to the extent such logs are under their control, … for a period appropriate to the intended purpose of the high-risk AI system, of at least six months, unless provided otherwise in the applicable Union or national law, in particular in Union law on the protection of personal data. (quoted from a secondary source; consolidated text on EUR-Lex was not opened)",
    assess: (e) => retention(e),
  },
  {
    id: "Art.26(6)", title: "Deployers keep the logs (≥ 6 months)", source: `${AIACT_LOG}`,
    text: "Deployers of high-risk AI systems shall keep the logs automatically generated by that high-risk AI system to the extent such logs are under their control, for a period appropriate to the intended purpose of the high-risk AI system, of at least six months, unless provided otherwise in applicable Union or national law, in particular in Union law on the protection of personal data. (quoted from a secondary source)",
    assess: (e) => retention(e),
  },
];

function retention(e: Evidence): { evidence: string[]; gaps: string[] } {
  const r = e.retention;
  return {
    evidence: [
      ...(r.spanDays !== null ? [`this ledger holds ${r.spanDays} days of events (${r.oldestTs} → ${r.newestTs}); ${r.atLeast183Days ? "at least" : "less than"} six months`] : []),
      ...(e.backup.made || e.backup.uploaded ? [`backups: ${e.backup.made} made, ${e.backup.verified} verified (${e.backup.verifiedFailed} failed), ${e.backup.uploaded} uploaded, ${e.backup.failed} failed`] : []),
      ...(e.sync.runs ? [`sync: ${e.sync.runs} run(s), ${e.sync.runsWithProblems} with problems, last ${e.sync.lastRunTs}`] : []),
    ],
    gaps: [
      "a span of days present now is not a retention policy: nothing here shows that deletion is prevented for six months, and `maintain --retain` can prune derived data",
      "the appropriate period for the intended purpose, and any data-protection limit on keeping logs, are for the deployer/provider to decide",
      ...(e.backup.made + e.backup.uploaded === 0 ? ["no backup receipt in the period: a lost disk loses the logs"] : []),
    ],
  };
}

export const CATALOG: Record<Framework, FrameworkDef> = {
  "owasp-asi": {
    id: "owasp-asi", name: "OWASP Top 10 for Agentic Applications for 2026 (ASI01–ASI10)", version: "2026 (published 2025-12-09)",
    applicability: [
      "A risk list, not a regulation or certifiable standard: there is nothing to be compliant with, only risks to show controls against.",
      "Mapping below is opengate's own: which receipts bear on each risk and which parts of it the tool does not address.",
    ],
    sources: [
      { url: OWASP_URL, read: "2026-11-02", note: "OWASP GenAI Security Project resource page (the PDF itself was not read in full)" },
      { url: "https://genai.owasp.org/2025/12/09/owasp-top-10-for-agentic-applications-the-benchmark-for-agentic-security-in-the-age-of-autonomous-ai/", read: "2026-11-02", note: "launch post: ASI01, ASI04–ASI09 incident examples" },
      { url: "https://auth0.com/blog/owasp-top-10-agentic-applications-lessons/", read: "2026-11-02", note: "secondary: ASI01–ASI10 one-line descriptions (names/descriptions paraphrased from it)" },
    ],
    controls: OWASP,
  },
  soc2: {
    id: "soc2", name: "SOC 2 Trust Services Criteria — Common Criteria CC6, CC7, CC8", version: "2017 TSC with revised points of focus (2022)",
    applicability: [
      "SOC 2 is an attestation by a licensed CPA firm about a service organisation's controls; no tool is 'SOC 2 compliant' and this pack is not an attestation.",
      "Use it as the system-generated evidence an auditor may ask for under CC6/CC7/CC8 for the AI-agent part of an environment.",
      "The AICPA revisions in 2022 changed points of focus only, not the criteria.",
    ],
    sources: [
      { url: AICPA_URL, read: "2026-11-02", note: "AICPA & CIMA, publisher page (document itself not opened)" },
      { url: `${OPENLANE}cc7_2`, read: "2026-11-02", note: "Openlane reproduction of criteria text and points of focus: CC6.1, CC6.3, CC7.1–CC7.4, CC8.1" },
    ],
    controls: SOC2,
  },
  "ai-act-art12": {
    id: "ai-act-art12", name: "EU AI Act (Regulation (EU) 2024/1689) — Art. 12 record-keeping; Art. 19 and 26(6) log retention", version: "as amended by the Digital Omnibus (Regulation (EU) 2026/1744)",
    applicability: [
      "Art. 12 applies to HIGH-RISK AI systems. A coding agent is usually not one; for most users this pack is good-practice evidence, not a legal obligation. Whether a given system is high-risk is a legal question this tool cannot answer.",
      "Application dates after the Digital Omnibus (in force 27 July 2026, per secondary sources): 2 December 2027 for Annex III high-risk systems, 2 August 2028 for those embedded in Annex I products. (Before the Omnibus: 2 August 2026 — Tessera-style marketing still quotes it.)",
      "Art. 12(1) binds the system (provider); Art. 19 the provider's retention; Art. 26(6) the deployer's retention. Six months is a floor, 'appropriate to the intended purpose' governs.",
      "The Act uses 'automatic recording of events (logs)' and 'traceability'; it does not say 'tamper-evident' or prescribe a log format.",
    ],
    sources: [
      { url: AIACT_DESK, read: "2026-11-02", note: "European Commission AI Act Service Desk: Art. 12 text" },
      { url: AIACT_ART12, read: "2026-11-02", note: "Art. 12 (search snippet)" },
      { url: AIACT_LOG, read: "2026-11-02", note: "secondary: Art. 19(1) and 26(6) wording" },
      { url: "https://agledger.ai/compliance/eu-ai-act/article-12", read: "2026-11-02", note: "secondary: Omnibus dates, Regulation (EU) 2026/1744 in force 27 July 2026" },
      { url: "https://labs.cloudsecurityalliance.org/research/csa-research-note-eu-ai-act-omnibus-vii-deadline-delay-20260/", read: "2026-11-02", note: "CSA research note on the delay (as cited in the landscape report)" },
    ],
    controls: AIACT,
  },
};

export function statusOf(c: { evidence: string[]; gaps: string[] }, ctl?: Control): Status {
  if (ctl?.notApplicable) return "not_applicable";
  if (c.evidence.length === 0) return "not_evidenced";
  return c.gaps.length === 0 ? "evidenced" : "partial";
}

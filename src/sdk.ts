/** Append-only tamper-evident ledger; writes throw to callers rather than exiting the process. */
export { Ledger } from "./ledger.ts";
/** Stored ledger event contract, including its hash-chain links and possibly truncated payload. */
export type { LedgerEvent } from "./ledger.ts";
/** Input contract for appending one agent event to the ledger. */
export type { EventInput } from "./ledger.ts";
/** Receipted memory store that refuses facts without real source events. */
export { MemoryStore } from "./memory.ts";
/** Receipted unfinished-work store with provenance-based staleness. */
export { TaskStore } from "./tasks.ts";
/** Receipted active-goal store with explicit human closure. */
export { GoalStore } from "./goals.ts";
/** Agent registry that records identity metadata but grants no authority. */
export { AgentStore } from "./agents.ts";
/** Receipted scratchpad store for operator-visible observations and decisions. */
export { NoteStore } from "./notes.ts";
/** Receipted report registry that detects missing and stale source files. */
export { ReportStore } from "./reports.ts";
/** Human-promoted golden-rule store; candidates never promote themselves. */
export { RuleStore } from "./rules.ts";
/** Search the redacted local FTS index with literal, bounded query semantics. */
export { search } from "./search.ts";
/** Incrementally refresh the derived search index and return the indexed row count. */
export { indexPending } from "./search.ts";
/** Compile a redacted, token-capped, receipted context without recording or printing. */
export { compileContext } from "./context.ts";
/** Derive measured, receipted suggestions without promotion or persistence. */
export { coach } from "./coach.ts";
/** Recall ranked, receipted memories within a bounded estimated-token budget. */
export { recall } from "./recall.ts";
/** Resolve a fact's full supersession chain and the receipts behind every link. */
export { factHistory } from "./history.ts";
/** Reconstruct redacted file changes from recorded Edit and Write events. */
export { fileHistory } from "./history.ts";
/** Mask recognized secrets and sensitive paths in a string before it leaves the ledger boundary. */
export { redact } from "./redact.ts";
/** Recursively redact strings and secret-bearing fields in structured values. */
export { redactValue } from "./redact.ts";
/** Identify publish-safety findings without modifying the inspected text. */
export { findings } from "./redact.ts";
/** Decide whether findings contain a credential-level publication blocker. */
export { critical } from "./redact.ts";
/** Verify and maintain local derived artifacts; failures throw and never exit the host process. */
export { maintain } from "./maintain.ts";
/** Format a decision note while requiring its rationale to remain attached. */
export { decisionContent } from "./notes.ts";
/** Resolve the operator-controlled Opengate home directory without creating it. */
export { opengateHome } from "./ledger.ts";
/** Resolve the default ledger path without opening or creating the database. */
export { defaultDbPath } from "./ledger.ts";
/** Estimate tokens conservatively as characters divided by four, rounded up. */
export { estTokens } from "./recall.ts";

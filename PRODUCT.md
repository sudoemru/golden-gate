# Product
<!-- impeccable:product-schema 1 -->

## Platform
web

## Users
- **The operator (primary, daily):** one developer who runs several coding agents (Claude Code, Codex, omp, Hermes, Cursor…) on their own machine, often in parallel fleets. Opens the panel to see what the agents did, what the brain learned, what the gate stopped, and what it cost — and to fix what is wrong without dropping to the CLI.
- **The launch visitor (equal weight for the panel's first screen):** a developer arriving from Show HN / the README who must understand in one look that this is a ledger with receipts, a brain that cites its sources, and a gate — not another memory plugin.

## Product Purpose
Golden Gate records every agent tool call to a hash-chained ledger on the operator's disk, distils durable facts from it into a shared brain that every fact must cite, hands those facts to agents when a prompt needs them, and gates risky calls before they run. The panel is the window onto all of it: the one place a fact can be FOLLOWED to the events it came from. Success: the operator trusts what agents know because they can see where it came from, and sees waste, risk and spend without running ten commands.

## Positioning
Every fact carries receipts — the events it was drawn from — and a fact with no source cannot be stored. The ledger is tamper-evident (`verify`). Everything is measured and published (docs/measurement.md), including failures. Local-first, zero dependencies, the operator's machine only. Golden Gate's claim is the one a hosted product cannot make: open, local, and every number and fact provable.

## Operating Context
- Served by `opengate panel` on 127.0.0.1 only, with a per-run token in the URL; read by the operator's own browser.
- Data: the ledger (~49k events), facts (~870), notes/decisions/todos, gate decisions, Recall / PromptHint receipts, DistillRun and lane usage, sessions per agent.
- Companion surfaces: the CLI (`opengate …`), `doctor`, `waste`, MCP tools used by agents.

## Capabilities and Constraints
- **Zero runtime dependencies:** node:http, one self-contained HTML string, no framework, no CDN, no web fonts, no build step (ADR). System font stacks only.
- **Security:** bind 127.0.0.1 only, per-run token on every request, every string passes redact(). The ledger is append-only and hash-chained; the panel never rewrites history.
- **Actions (operator decision 24.09.2026):** safe, receipted actions are allowed from the panel — close a todo, correct a fact, supersede a duplicate fact, promote/drop a golden rule, add a note or decision. Each goes through the same store functions the CLI uses and leaves a ledger event. Gate "ask" approval from the panel is NOT in scope yet (needs a pending-approval model and a threat-model change).
- Terminology: ledger, event, receipt, fact (kinds: fact, structure, open_thread, preference), golden rule, gate decision (allow/ask/deny/route), session, agent, lane, distill, recall, hint.

## Brand Commitments
- Project name **Golden Gate**; command `opengate`; npm package `@sudoemru/open-gate`.
- Voice: plain, measured, never hype; a number is shown only with its source; failures are stated, not hidden.
- Product UI copy is English (international launch); operator-facing reports may be Turkish.

## Evidence on Hand
- Real ledger data on this machine (events, facts, gate decisions, distill cost, lane spend) — the panel shows real data, never demo numbers.
- docs/measurement.md (sections 5.1–5.49) — every product claim's measurement.
- No testimonials, customers or benchmarks exist; none may be invented.

## Product Principles
1. Receipts over assertions — anything shown can be followed to the events behind it.
2. Measured, not claimed — a figure without a source is not displayed.
3. Local and quiet — nothing leaves the machine; the tool never pushes itself into the agent's context beyond a hard budget.
4. Fail-closed where it matters, fail-open where it does not — the gate refuses on doubt, the recorder never breaks a session.
5. Tamper-evident, not tamper-proof — say plainly what the chain proves and what it does not.

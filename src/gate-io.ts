/**
 * The PreToolUse wire contract.
 *
 * Kept in its own module and pure, because this is the one place where being
 * wrong is expensive in both directions: a malformed reply either blocks work
 * the operator wanted, or waves through the thing the gate exists to catch.
 *
 * Verified, not guessed:
 *  - The reply shape is `hookSpecificOutput`. The old top-level
 *    `{decision, reason}` is deprecated for PreToolUse and is not emitted.
 *  - `exit 2` blocks unconditionally — even if the JSON said allow. It is the
 *    only guaranteed block, so a deny sends both.
 *  - A PreToolUse timeout fails OPEN at the harness level. That is why the gate
 *    keeps its own clock well inside the harness ceiling and decides for itself
 *    rather than letting the deadline decide (see gate.ts).
 */
export type PreToolUseInput = {
  sessionId: string;
  cwd: string | null;
  toolName: string;
  toolInput: unknown;
  toolUseId: string | null;
  permissionMode: string | null;
};

export type GateOutput = {
  stdout: string;
  exitCode: 0 | 2;
  /** Gemini's docs show exit 2 + stderr text AND stdout JSON on a block; Codex requires the reason on stderr. Unset elsewhere. */
  stderr?: string;
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** Antigravity's `workspacePaths` (docs, read 2026-11-02): the first entry is the best cwd it offers. */
export const firstPath = (v: unknown): string | null => (Array.isArray(v) && typeof v[0] === "string" ? v[0] : null);

/** parsePreToolUse for a harness whose stdin is Claude Code's shape but whose tool names are its own. */
export const parseAliased = (harness: string) => (raw: string): PreToolUseInput | null => canonicalTool(harness, parsePreToolUse(raw));

export function parsePreToolUse(raw: string): PreToolUseInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const toolName = str(o.tool_name);
  if (!toolName) return null; // without a tool name there is nothing to decide about
  return {
    sessionId: str(o.session_id) ?? "unknown",
    cwd: str(o.cwd),
    toolName,
    toolInput: o.tool_input,
    toolUseId: str(o.tool_use_id),
    permissionMode: str(o.permission_mode),
  };
}

/**
 * `route` (2.3) is decided in gate.ts, not here: this wire format has no
 * field for a rewritten argument, so a route that reaches this renderer has
 * already been turned into a `deny` with "use <rewritten> instead" in the
 * reason. `_route` exists only so this stays call-compatible with a `render`
 * that DOES use it (Cursor's, below).
 */
export function buildOutput(
  decision: "allow" | "deny" | "ask",
  reason: string,
  _route?: { field: string; to: string },
  systemMessage?: string,
  updatedInput?: unknown,
  advice?: string,
): GateOutput {
  // Fail-closed on the wire too (S-020): anything but allow/ask leaves as deny + exit 2.
  const wire = decision === "allow" || decision === "ask" ? decision : "deny";
  return {
    stdout: JSON.stringify({
      ...(systemMessage ? { systemMessage } : {}),
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: wire,
        permissionDecisionReason: reason,
        // Failure immunity (advise mode): one line for the agent. Claude Code's documented PreToolUse field; not live-verified here.
        ...(wire === "allow" && advice ? { additionalContext: advice } : {}),
        // Sealed resume: Claude Code runs the APPROVED input, not the retry's (sealed-resume.ts).
        ...(wire === "allow" && updatedInput && typeof updatedInput === "object" && !Array.isArray(updatedInput) ? { updatedInput } : {}),
      },
    }),
    // exit 2 is the only guaranteed block, so a deny sends it alongside the JSON.
    exitCode: wire === "deny" ? 2 : 0,
  };
}

/**
 * Every rule in the policy is written against Claude Code's tool names (`Bash`, `Write`, `Edit`). Each other
 * harness names its shell tool differently (Cursor `Shell`, Gemini `run_shell_command`, Copilot `bash`,
 * Antigravity `run_command`, OpenClaw `exec`), and a call under a name no rule knows is an UNEXAMINED call:
 * the contract tests showed an exfiltration command allowed on all five. So each parser maps its vendor's
 * names here, once, and the rest of the gate only ever sees the canonical ones.
 */
const TOOL_ALIASES: Record<string, Record<string, string>> = {
  cursor: { Shell: "Bash" },
  gemini: { run_shell_command: "Bash", write_file: "Write", replace: "Edit" },
  copilot: { bash: "Bash", powershell: "Bash" },
  antigravity: { run_command: "Bash" },
  openclaw: { exec: "Bash", bash: "Bash" },
};
export function canonicalTool(harness: string, input: PreToolUseInput | null): PreToolUseInput | null {
  if (!input) return input;
  const to = TOOL_ALIASES[harness]?.[input.toolName];
  if (!to) return input;
  let toolInput = input.toolInput;
  // Antigravity's run_command carries the command line as `CommandLine`; the shell rules read `command`.
  if (harness === "antigravity" && toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const a = toolInput as Record<string, unknown>;
    if (typeof a.command !== "string" && typeof a.CommandLine === "string") toolInput = { ...a, command: a.CommandLine };
  }
  return { ...input, toolName: to, toolInput };
}

// ── Cursor ───────────────────────────────────────────────────────────────────

/**
 * Cursor's input. `preToolUse` is Claude Code's shape under other names;
 * `beforeShellExecution` sends only `{command, cwd}` and no tool name, so it
 * is a Bash call by definition. Cursor can show a dialog, so its mode is one
 * in which an ask reaches a human. Contract: cursor.com/docs/hooks.
 */
export function parseCursor(raw: string): PreToolUseInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const base = { sessionId: str(o.conversation_id) ?? "unknown", cwd: str(o.cwd), toolUseId: str(o.tool_use_id), permissionMode: "default" };

  if (o.hook_event_name === "beforeShellExecution" || (typeof o.command === "string" && !o.tool_name)) {
    const command = str(o.command);
    if (!command) return null;
    return { ...base, toolName: "Bash", toolInput: { command } };
  }
  const toolName = str(o.tool_name);
  if (!toolName) return null;
  return canonicalTool("cursor", { ...base, toolName, toolInput: o.tool_input });
}

/**
 * Cursor's output: `{permission, user_message, agent_message}`. Exit 2 is kept
 * on deny as well — it blocks on its own even if the body were ignored, which
 * is the same belt-and-braces the Claude Code path uses.
 *
 * `route` (2.3): Cursor is the one harness that can actually rewrite the call
 * rather than just refuse it, via the documented `updated_input` field on an
 * allow reply. `route` is only ever passed alongside `decision === "allow"` —
 * gate.ts has already re-judged the rewrite before it gets here — so the
 * `decision === "deny"` branch never needs to consider it.
 */
export function buildCursorOutput(decision: "allow" | "deny" | "ask", reason: string, route?: { field: string; to: string }): GateOutput {
  const body: Record<string, unknown> =
    decision === "deny" ? { permission: "deny", user_message: reason, agent_message: reason } : { permission: decision };
  if (decision === "allow" && route) body.updated_input = { [route.field]: route.to };
  return { stdout: JSON.stringify(body), exitCode: decision === "deny" ? 2 : 0 };
}

// ── Hermes ───────────────────────────────────────────────────────────────────

/**
 * Hermes has no approval dialog. An `ask` is handled by the gate's approver
 * chain (Telegram when configured) and otherwise denied; if one reaches this
 * renderer anyway, failing closed is the only safe wire result.
 */
export function buildHermesOutput(decision: "allow" | "deny" | "ask", reason: string): GateOutput {
  if (decision === "allow") return { stdout: "", exitCode: 0 };
  const oneLine = reason.split(/\r?\n/, 1)[0]!.replace(/^opengate:\s*/i, "");
  return { stdout: `opengate: ${oneLine}`, exitCode: 2 };
}

// ── Codex ────────────────────────────────────────────────────

/**
 * Codex reads Claude Code's stdin shape, but NOT its reply. Measured against
 * codex-cli 0.155.1 (19.09): an `allow` or `ask` permissionDecision is
 * rejected as "unsupported", and Codex marks the hook Failed — the call then
 * runs anyway, so the default renderer was failing on every allowed call. The
 * only decision Codex accepts is `deny`; an exit 2 must also carry its reason
 * on stderr, or Codex reports that instead of the block.
 *
 * So: allow is silence, and an `ask` that reaches this renderer fails closed,
 * the same call Hermes and Gemini make — Codex has no dialog to put it in.
 */
export function buildCodexOutput(decision: "allow" | "deny" | "ask", reason: string): GateOutput {
  if (decision === "allow") return { stdout: "", exitCode: 0 };
  const oneLine = reason.split(/\r?\n/, 1)[0]!.replace(/^opengate:\s*/i, "");
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `opengate: ${oneLine}`,
      },
    }),
    stderr: `opengate: ${oneLine}`,
    exitCode: 2,
  };
}

// ── Gemini CLI ───────────────────────────────────────────────────────────────

/**
 * Gemini CLI's stdin (BeforeTool) carries the same field names as Claude
 * Code's, so parsing reuses `parsePreToolUse` unchanged — only the reply
 * shape differs. Its block JSON is a top-level `{decision, reason}` object,
 * the shape Claude Code deprecated for PreToolUse but the one Gemini's own
 * docs show (geminicli.com/docs/hooks/reference/). Docs allow exit 2 +
 * stderr text AND the stdout JSON on a block, so both are sent.
 *
 * Gemini documents no approval dialog, and fail-open/fail-closed on a hook
 * crash or timeout is UNDETERMINED per the docs — so an `ask` that reaches
 * this renderer fails closed, the same call Hermes makes.
 */
export function buildGeminiOutput(decision: "allow" | "deny" | "ask", reason: string): GateOutput {
  if (decision === "allow") return { stdout: "", exitCode: 0 };
  const oneLine = reason.split(/\r?\n/, 1)[0]!.replace(/^opengate:\s*/i, "");
  return { stdout: JSON.stringify({ decision: "deny", reason: oneLine }), stderr: oneLine, exitCode: 2 };
}

// ── GitHub Copilot CLI ───────────────────────────────────────────────────────

/**
 * Copilot CLI's `preToolUse` stdin is `{toolName, toolArgs}` — `toolArgs` is
 * itself a JSON *string* that must be parsed, and no `session_id`/`cwd` field
 * is documented anywhere in the payload (docs.github.com/en/copilot/concepts/
 * agents/hooks). Both degrade the same way Claude Code's missing optional
 * fields do rather than fail the parse.
 */
export function parseCopilot(raw: string): PreToolUseInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const toolName = str(o.toolName);
  if (!toolName) return null;
  let toolInput: unknown = o.toolArgs;
  if (typeof o.toolArgs === "string") {
    try {
      toolInput = JSON.parse(o.toolArgs);
    } catch {
      // Not JSON — keep the raw string per the brief rather than discard it.
      toolInput = o.toolArgs;
    }
  }
  return canonicalTool("copilot", { sessionId: str(o.sessionId) ?? "unknown", cwd: str(o.cwd), toolName, toolInput, toolUseId: null, permissionMode: null });
}

/**
 * Copilot's block reply: exact fields `permissionDecision`/`permissionDecisionReason`,
 * exit 2 alongside it. No approval dialog is documented, so `ask` fails closed here too.
 */
export function buildCopilotOutput(decision: "allow" | "deny" | "ask", reason: string): GateOutput {
  if (decision === "allow") return { stdout: "", exitCode: 0 };
  const oneLine = reason.split(/\r?\n/, 1)[0]!.replace(/^opengate:\s*/i, "");
  return { stdout: JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: oneLine }), exitCode: 2 };
}

// ── OpenClaw ─────────────────────────────────────────────────────────────────

/**
 * OpenClaw's plugin never talks to this renderer's JSON — it only checks the
 * `gate` subprocess's exit code and reads a one-line reason off stdout, then
 * translates that itself into the documented `{ block: true, blockReason }`
 * shape (see `wireOpenclaw` in adapters.ts). So this is the same shape as
 * Hermes's, by design (brief: "exit 2 + one line reason — like Hermes"), not
 * a coincidence: neither harness's wire format has anywhere else to put a
 * decision. OpenClaw documents no approval dialog either, so an `ask` that
 * reaches this renderer fails closed, the same call every other undocumented
 * harness makes.
 */
export function buildOpenclawOutput(decision: "allow" | "deny" | "ask", reason: string): GateOutput {
  if (decision === "allow") return { stdout: "", exitCode: 0 };
  const oneLine = reason.split(/\r?\n/, 1)[0]!.replace(/^opengate:\s*/i, "");
  return { stdout: `opengate: ${oneLine}`, exitCode: 2 };
}

// ── Google Antigravity ───────────────────────────────────────────────────────

/**
 * Antigravity's PreToolUse stdin (docs/plans/2026-09-17-p5-antigravity-contract.md
 * §2): `toolCall{name,args}`, `stepIdx`, plus "common fields" the docs
 * mention but never enumerate. Field names differ from Claude Code's
 * (`toolCall.name`/`toolCall.args` vs `tool_name`/`tool_input`), so this is
 * its own parser, not a reuse of `parsePreToolUse`.
 *
 * No session/cwd field name is documented among those "common fields" — same
 * gap Copilot's payload has — so both degrade the same way Copilot's
 * undocumented ones do (`sessionId` "unknown", `cwd` null) rather than guess
 * at a name. `stepIdx` is a position in the run, not a call id, so it is not
 * repurposed as `toolUseId`.
 *
 * `permissionMode` is fixed at `"default"`: the docs say Antigravity's `ask`
 * decision "Prompts the user" — same reasoning as Cursor's parser, this is a
 * harness whose `ask` reaches a human, and `ASK_WORKS_IN` (gate.ts) is keyed
 * on mode.
 */
export function parseAntigravity(raw: string): PreToolUseInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const toolCall = o.toolCall && typeof o.toolCall === "object" && !Array.isArray(o.toolCall) ? (o.toolCall as Record<string, unknown>) : null;
  const toolName = str(toolCall?.name);
  if (!toolName) return null;
  return canonicalTool("antigravity", {
    sessionId: str(o.conversationId) ?? str(o.sessionId) ?? "unknown",
    cwd: firstPath(o.workspacePaths) ?? str(o.cwd),
    toolName,
    toolInput: toolCall?.args,
    toolUseId: null,
    permissionMode: "default",
  });
}

/**
 * Antigravity's PreToolUse reply: the documented `decision` field
 * (`allow|deny|ask|force_ask|deny_unless_prior_grant`), of which this adapter
 * only ever emits three — `force_ask` and `deny_unless_prior_grant` are never
 * used (brief: our own ask/deny pair already covers what they are for).
 * `deny` is a "hard block" per the docs and pairs with exit 2, the same
 * belt-and-braces every other renderer here uses. `ask` "Prompts the user,
 * but respects 'Always Allow' settings" — unlike every undocumented-dialog
 * harness above, this one is NOT failed closed: it is passed straight
 * through, since Antigravity has an approval dialog of its own (reachable
 * because `parseAntigravity` fixes `permissionMode` at `"default"`, in
 * `ASK_WORKS_IN`).
 */
export function buildAntigravityOutput(decision: "allow" | "deny" | "ask", reason: string): GateOutput {
  const oneLine = reason.split(/\r?\n/, 1)[0]!.replace(/^opengate:\s*/i, "");
  if (decision === "allow") return { stdout: JSON.stringify({ decision: "allow" }), exitCode: 0 };
  if (decision === "ask") return { stdout: JSON.stringify({ decision: "ask", reason: oneLine }), exitCode: 0 };
  return { stdout: JSON.stringify({ decision: "deny", reason: oneLine }), exitCode: 2 };
}

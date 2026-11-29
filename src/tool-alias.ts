/**
 * Other names for the same act (audit of 0.9.0-beta.7).
 *
 * Every rule in the policy is written against Claude Code's tool names and field names (`Bash`.command,
 * `Write`.file_path). A call the rules do not recognise is not "safe", it is UNEXAMINED: the harness runs it
 * all the same. Per-harness tables (gate-io.ts TOOL_ALIASES) catch the names someone thought of; this is the
 * net under them, shape-based and harness-independent:
 *
 *   - a tool that carries a command line (`command`/`cmd`/`CommandLine`/`script`, a bare string or an argv
 *     array, or code to execute) is ALSO judged as `Bash`;
 *   - a tool that carries a target path under another key (`path`, `filePath`, `TargetFile`, …) and either
 *     is a known writing tool, is named like one, or carries content to write, is ALSO judged as `Write` and
 *     `Edit` on that path;
 *   - an `apply_patch` body is ALSO judged as a `Write` to every file it names.
 *
 * The extra views can only TIGHTEN (gate.ts keeps a view's verdict only when it asks or denies more than the
 * call as sent), so a wrong guess here costs a question, never a hole. A read-only tool (`read_file`, `view`)
 * is not given a write view: reading a protected path is not what the write rules guard.
 */

export type View = { toolName: string; toolInput: Record<string, unknown> };

const PATH_KEYS = [
  "file_path", "path", "filePath", "filepath", "file", "filename", "fileName", "absolute_path", "absolutePath", "abs_path",
  "target_file", "targetFile", "TargetFile", "target_path", "targetPath", "notebook_path", "output_path", "outputPath", "output_file", "dest", "destination",
] as const;
/** Content keys by what they hold: the whole new file, or the replacement text of an edit. */
const CONTENT_KEYS = ["content", "file_text", "fileText", "contents", "CodeContent", "text", "data", "code_edit", "new_source"] as const;
const REPLACEMENT_KEYS = ["new_string", "new_str", "newText", "new_text", "newString", "ReplacementContent", "replacement", "insert_text", "replace"] as const;
const OLD_KEYS = ["old_string", "old_str", "oldText", "old_text", "oldString", "TargetContent", "search"] as const;
const EDIT_LISTS = ["edits", "changes", "operations"] as const;

const WRITING_TOOL = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const WRITE_NAME = /(?:write|edit|patch|replace|create|save|append|insert|str_replace|apply|delete|remove|rename|move|copy|touch|mkdir|truncate|overwrite|modify|update|put)/i;
const READ_NAME = /^(?:read|view|cat|open|glob|grep|ls|list|search|find|get|fetch|stat|tree|head|tail|notebookread)/i;
const SHELL_NAME = /(?:^|[_\-.\s:/])(?:bash|sh|zsh|shell|terminal|exec|execute|run|command|cmd|powershell|pwsh|eval|repl|interpreter|python|node)(?:$|[_\-.\s:/])/i;

const COMMAND_KEYS = ["command", "cmd", "CommandLine", "commandLine", "command_line", "shell_command", "bash_command", "script", "bash", "sh", "argv", "args"] as const;
const CODE_KEYS = ["code", "python", "python_code", "source", "snippet"] as const;

const PATCH_BODY = /^\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File:)|^\+\+\+ /m;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** An argv array as the line a shell would have been given. */
function joinArgv(v: unknown): string | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > 512 || !v.every((x) => typeof x === "string")) return null;
  return (v as string[]).map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}

/** The paths named by a patch body (`*** Update File: x`, unified `+++ b/x`). */
export function patchPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+?)\s*$/gm)) out.add(m[1]!);
  for (const m of text.matchAll(/^\*\*\* Move to:\s*(.+?)\s*$/gm)) out.add(m[1]!);
  for (const m of text.matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm)) if (m[1] !== "/dev/null") out.add(m[1]!);
  return [...out].slice(0, 64);
}

/** Extra judgements for a call; empty for the common, already-canonical shapes. */
export function aliasViews(toolName: string, toolInput: unknown): View[] {
  const views: View[] = [];
  const shell = toolName === "Bash";

  // ── a command line under any other shape ────────────────────────────────────
  if (typeof toolInput === "string" || Array.isArray(toolInput)) {
    const line = typeof toolInput === "string" ? toolInput : joinArgv(toolInput);
    if (line && line.trim()) views.push({ toolName: "Bash", toolInput: { command: line } });
  } else if (isObj(toolInput)) {
    const input = toolInput;
    for (const k of COMMAND_KEYS) {
      const v = input[k];
      const line = typeof v === "string" ? str(v) : joinArgv(v);
      if (!line) continue;
      if (PATCH_BODY.test(line)) continue; // a patch is judged as the files it names, below
      // Bash's own `command` string is what every rule already reads.
      if (shell && k === "command" && typeof v === "string") continue;
      views.push({ toolName: "Bash", toolInput: { command: line } });
    }
    // A desktop-control tool typing text into a window: if the window is a terminal, that is a command line.
    if (!shell && (input.action === "type" || input.action === "key") && /computer|desktop|keyboard|xdotool|screen/i.test(toolName)) {
      const typed = str(input.text);
      if (typed && typed.trim()) views.push({ toolName: "Bash", toolInput: { command: typed.replace(/\r/g, "\n") } });
    }
    // Code handed to an interpreter: only for a tool that executes (a `code` field on a `format_code` tool is data).
    if (!shell && SHELL_NAME.test(toolName)) {
      for (const k of CODE_KEYS) {
        const v = str(input[k]);
        if (v) views.push({ toolName: "Bash", toolInput: { command: `python3 - <<'GG_CODE_EOF'\n${v}\nGG_CODE_EOF` } });
      }
    }

    // ── a write under another name or field ───────────────────────────────────
    const known = WRITING_TOOL.has(toolName);
    const contentKey = [...CONTENT_KEYS, ...REPLACEMENT_KEYS, ...OLD_KEYS, ...EDIT_LISTS].find((k) => input[k] !== undefined);
    // The text-editor tools take a `command` verb: `view` reads, whatever the tool's name says.
    const reading = typeof input.command === "string" && /^(?:view|read|show|list|open|find|search|get|stat)$/i.test(input.command) && contentKey === undefined;
    const writing = !reading && (known || (!READ_NAME.test(toolName) && (WRITE_NAME.test(toolName) || contentKey !== undefined)));
    if (writing) {
      const content = CONTENT_KEYS.map((k) => str(input[k])).find((x) => x !== null) ?? "";
      const replacement = REPLACEMENT_KEYS.map((k) => str(input[k])).find((x) => x !== null) ?? content;
      for (const k of PATH_KEYS) {
        const p = str(input[k]);
        if (!p) continue;
        if (known && (k === "file_path" || (toolName === "NotebookEdit" && k === "notebook_path"))) continue;
        const rest = { ...input };
        for (const tool of ["Write", "Edit"]) views.push({ toolName: tool, toolInput: { ...rest, file_path: p, content, new_string: replacement } });
        break;
      }
      // A list of per-file edits ({edits:[{path,…}]}).
      for (const list of EDIT_LISTS) {
        const items = input[list];
        if (!Array.isArray(items)) continue;
        for (const it of items.slice(0, 64)) {
          if (!isObj(it)) continue;
          const p = PATH_KEYS.map((k) => str(it[k])).find((x) => x !== null);
          if (p) views.push({ toolName: "Edit", toolInput: { file_path: p, new_string: REPLACEMENT_KEYS.map((k) => str(it[k])).find((x) => x !== null) ?? "" } });
        }
      }
    }

    // ── a patch body ──────────────────────────────────────────────────────────
    if (!shell) {
      for (const k of ["command", "input", "patch", "diff", "content", "changes", "text"]) {
        const v = input[k];
        const body = typeof v === "string" ? v : joinArgv(v)?.length ? (v as string[]).join("\n") : null;
        if (!body || !PATCH_BODY.test(body)) continue;
        for (const p of patchPaths(body)) views.push({ toolName: "Write", toolInput: { file_path: p, content: body } });
      }
    }
  }

  // The same view twice is one view.
  const seen = new Set<string>();
  return views.filter((v) => {
    const key = `${v.toolName}\0${JSON.stringify(v.toolInput)}`;
    if (seen.has(key) || key === `${toolName}\0${JSON.stringify(toolInput)}`) return false;
    seen.add(key);
    return true;
  }).slice(0, 32);
}

/**
 * Longest command line (or interpreter source) a call carries, in characters. A shell command over a mebibyte is
 * not something anyone types; analysing one costs seconds (4 s at 1 MiB, the 8 s deadline at 8 MiB) before the same
 * fail-closed deny, so the gate refuses it up front (gate.ts, MAX_COMMAND_CHARS). A file BODY (`content`) is not a command.
 */
export function longestCommand(toolName: string, toolInput: unknown): number {
  const len = (v: unknown): number => {
    if (typeof v === "string") return v.length;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return (v as string[]).reduce((n, x) => n + x.length + 1, 0);
    return 0;
  };
  if (typeof toolInput === "string" || Array.isArray(toolInput)) return len(toolInput);
  if (!isObj(toolInput)) return 0;
  let max = 0;
  for (const k of COMMAND_KEYS) max = Math.max(max, len(toolInput[k]));
  if (toolName === "Bash" || SHELL_NAME.test(toolName)) for (const k of CODE_KEYS) max = Math.max(max, len(toolInput[k]));
  return max;
}

/**
 * Largest file body a write-like call carries (new file, replacement text, one entry of an edit list, a patch), in
 * characters. Like a command line, a body past the cap (gate.ts MAX_BODY_CHARS) is not analysed: scanning it costs
 * seconds (2.8 s at 8 MiB) for text no rule can usefully read at that size, so the gate asks at once instead.
 */
export function longestBody(toolName: string, toolInput: unknown): number {
  if (!isObj(toolInput) || !(WRITING_TOOL.has(toolName) || WRITE_NAME.test(toolName))) return 0;
  const len = (v: unknown): number => (typeof v === "string" ? v.length : 0);
  let max = 0;
  for (const k of [...CONTENT_KEYS, ...REPLACEMENT_KEYS, ...OLD_KEYS, "patch", "input", "diff"]) max = Math.max(max, len(toolInput[k]));
  for (const k of EDIT_LISTS) {
    const list = toolInput[k];
    if (!Array.isArray(list)) continue;
    for (const it of list.slice(0, 4096)) {
      if (!isObj(it)) continue;
      for (const kk of [...CONTENT_KEYS, ...REPLACEMENT_KEYS, ...OLD_KEYS]) max = Math.max(max, len(it[kk]));
    }
  }
  return max;
}

# Sealed resume

A Hermes ask never waits: the call is blocked at once, you approve later, and the agent has to retry the identical call. If it forgets, rephrases or its context rolled over, the approval is wasted. Sealed resume lets **you** re-run exactly the approved call, once.

```
opengate sealed status            # default: ON for Hermes, off for Claude Code / Codex / the MCP proxy
opengate sealed enable            # ON for every harness
opengate sealed disable           # OFF for every harness, Hermes included
opengate sealed list              # ready approvals, each with a one-use handle
opengate sealed run <handle>              # prints the approved call and spends the approval
opengate sealed run <handle> --run        # runs it (shell commands only), in the recorded cwd
opengate sealed run <handle> --json       # for a harness: {tool, input, cwd}
```

## Why it does not weaken the approval

- **Sealed, not logged.** With sealing on (the default for Hermes; opt-in up to 0.9.0-beta.34), each new ask stores the exact call (tool, input, cwd) encrypted — AES-256-GCM, key derived from `approval-secret`, AAD = the request nonce — in `~/.opengate/resume/<nonce>.seal` (0600), removed on use or after 2 h. The ledger keeps only the fingerprint it already held; no panel, chat or log sees the input.
- **Same binding.** Redeeming requires, from the ledger: the request's *first* answer is an approve, inside the same use window the agent's retry would have had, the stored command hash still matches the summary, and the approval was not consumed.
- **Same spent-once.** The `ApprovalDeferredConsumed` receipt is appended *before* the input is decrypted and the earliest receipt wins a race — the very receipt the agent's own retry writes. An approval is used by the retry **or** the resume, never both (tested in both orders).
- **Exact input.** After decrypting, the call is re-fingerprinted and must equal the fingerprint the approval was bound to; a swapped or damaged seal fails closed (the approval stays spent).
- **Operator-only.** `sealed` is refused for agent sessions, like approving; handles are printed only to your terminal; the web panel shows states, never handles or inputs.

## From the phone: "Onayla ve çalıştır" and "Yeniden iste"

Two buttons build on the seal. Both need the Telegram chat loop (`opengate telegram chat` / the service), because it is the only thing that reads button presses.

- **Onayla ve çalıştır** (approve & run) appears on the card of a **Hermes ask** that is a **shell command** and whose exact call is sealed (a parked Claude Code / Codex ask keeps `opengate sealed run`). One tap writes the ordinary approval and then runs the sealed command once, on the machine the gate runs on, in the recorded directory. Nothing about the approval is wider:
  - the button data is signed with the same HMAC as every approval button, and the MAC covers `approve:run` — a plain "approve" cannot be replayed as a run, nor the reverse; every other surface (panel, web link, Slack/Discord bridges, the blocking approver) refuses the button instead of reading it as an approve;
  - the run spends the approval through the same `ApprovalDeferredConsumed` receipt as the agent's retry, earliest receipt wins: the call runs by the retry **or** from the phone, never both;
  - the sealed input is re-fingerprinted against the approved fingerprint first; a damaged or swapped seal is refused and nothing runs;
  - the command is judged again by today's home policy (a rule that became a `deny` since the ask stops it) and an operator halt stops it;
  - the child process gets no Golden Gate secret (bot token, keys), has a 10-minute deadline, and **its output never leaves the machine**: the chat gets exit code, duration and byte count; the output is kept in `~/.opengate/resume/<id>.out` (0600, removed after 2 h);
  - the agent is told once: its next identical call is refused with "already run ONCE by the operator from their phone (… exit N)" instead of becoming a second ask for a command that already ran. Sent again after that, it is an ordinary new ask.
  - Without a seal (sealing off, not a shell command), and for a team-routed ask that only the team's verdict releases, a press approves **nothing** and says so (such an ask gets neither button). `{ "approvals": { "phoneRun": false } }` in the home policy removes the button.
- **Yeniden iste** (re-ask) is the one button an **expired** request keeps. A tap re-issues the identical question under a new id with a fresh request window: same fingerprint, same redacted summary and reason, the sealed call moved to the new id. It approves nothing — you still answer the new card. Only a request that ran out unanswered can be re-asked (not a denied one), once, within an hour of its expiry; a forged or moved button is refused with an `ApprovalCallbackRefused` receipt.

Receipts: `ApprovalReasked {nonce, by}`, `ApprovalRunStarted`, `ApprovalRunFinished {exit, ms, bytes}` (never output), `ApprovalRunRefused {why}`, `ApprovalRunNoticed`.

## Scope

On by default for **Hermes** (deferred asks); `opengate sealed disable` turns it off. Claude Code's approval is a rendezvous code bound to the denied call in the same session (`session-approval.ts`), and its hook cannot inject a stored input into the harness; the exact retry is already what that flow spends, so there is nothing safe to resume from outside the session. Other harnesses with deferred asks can adopt the same `seal` hook in `DeferredApprovals`.

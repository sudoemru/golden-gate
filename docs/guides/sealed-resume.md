# Sealed resume

A Hermes ask never waits: the call is blocked at once, you approve later, and the agent has to retry the identical call. If it forgets, rephrases or its context rolled over, the approval is wasted. Sealed resume lets **you** re-run exactly the approved call, once.

```
opengate sealed enable            # off by default
opengate sealed list              # ready approvals, each with a one-use handle
opengate sealed run <handle>              # prints the approved call and spends the approval
opengate sealed run <handle> --run        # runs it (shell commands only), in the recorded cwd
opengate sealed run <handle> --json       # for a harness: {tool, input, cwd}
```

## Why it does not weaken the approval

- **Sealed, not logged.** With sealing on, each new ask stores the exact call (tool, input, cwd) encrypted — AES-256-GCM, key derived from `approval-secret`, AAD = the request nonce — in `~/.opengate/resume/<nonce>.seal` (0600), removed on use or after 2 h. The ledger keeps only the fingerprint it already held; no panel, chat or log sees the input.
- **Same binding.** Redeeming requires, from the ledger: the request's *first* answer is an approve, inside the same use window the agent's retry would have had, the stored command hash still matches the summary, and the approval was not consumed.
- **Same spent-once.** The `ApprovalDeferredConsumed` receipt is appended *before* the input is decrypted and the earliest receipt wins a race — the very receipt the agent's own retry writes. An approval is used by the retry **or** the resume, never both (tested in both orders).
- **Exact input.** After decrypting, the call is re-fingerprinted and must equal the fingerprint the approval was bound to; a swapped or damaged seal fails closed (the approval stays spent).
- **Operator-only.** `sealed` is refused for agent sessions, like approving; handles are printed only to your terminal; the web panel shows states, never handles or inputs.

## Scope

Implemented for **Hermes** (deferred asks). Claude Code's approval is a rendezvous code bound to the denied call in the same session (`session-approval.ts`), and its hook cannot inject a stored input into the harness; the exact retry is already what that flow spends, so there is nothing safe to resume from outside the session. Other harnesses with deferred asks can adopt the same `seal` hook in `DeferredApprovals`.

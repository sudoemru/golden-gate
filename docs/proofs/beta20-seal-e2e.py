#!/usr/bin/env python3
"""Sealed resume with Claude Code, end to end through the real CLI (`node src/cli.ts gate` / `hook`), temp OPENGATE_HOME."""
import json, os, re, subprocess, shutil, sys

ROOT = "/home/user/.hermes/cache/scratch/r7/seal"
HOME = ROOT + "/og"
REPO = "/home/user/work/og-r7b"
shutil.rmtree(ROOT, ignore_errors=True)  # our own scratch dir only
os.makedirs(HOME)

env = {k: v for k, v in os.environ.items() if not k.startswith("OPENGATE_") and k not in ("CODEX_HOME",)}
env["OPENGATE_HOME"] = HOME
env["HOME"] = ROOT + "/home"
os.makedirs(env["HOME"], exist_ok=True)

policy = {"version": 1, "default": "allow", "rules": [
    {"tool": "Bash", "argMatches": {"command": "\\bdeploy\\b"}, "action": "ask", "reason": "Deploys production"}]}
open(HOME + "/policy.json", "w").write(json.dumps(policy))

def cli(args, stdin=None, label=None):
    p = subprocess.run(["node", "src/cli.ts"] + args, cwd=REPO, env=env, input=stdin, capture_output=True, text=True, timeout=120)
    return p

def pty_cli(args):
    # enable/disable are operator verbs: give them a pty
    cmd = "node src/cli.ts " + " ".join(args)
    p = subprocess.run(["script", "-qec", cmd, "/dev/null"], cwd=REPO, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
    return p.stdout.replace("\r", "")

def pre(command, tid, extra=None):
    ti = {"command": command}
    ti.update(extra or {})
    return json.dumps({"session_id": "s-r7", "hook_event_name": "PreToolUse", "cwd": "/work/project", "tool_name": "Bash",
                       "tool_input": ti, "permission_mode": "auto", "tool_use_id": tid})

def show(title, p):
    out = p.stdout.strip()
    try:
        h = json.loads(out)["hookSpecificOutput"]
        out = json.dumps({k: h[k] for k in h if k != "hookEventName"}, indent=1)
    except Exception:
        pass
    print("### " + title)
    print(out[:900])
    if p.stderr.strip():
        print("stderr: " + p.stderr.strip()[:300])
    print()
    return out

def decision(p):
    try:
        return json.loads(p.stdout)["hookSpecificOutput"]
    except Exception:
        return {}

print("$ opengate sealed enable   (pty)\n" + pty_cli(["sealed", "enable"]))
G = ["gate"]

print("=== A. approved retry gets updatedInput (retry changed unbound fields) ===")
p1 = cli(G, pre("make deploy", "t1", {"timeout": 5000, "description": "ship it"}))
d1 = decision(p1); show("1. first call (deploy) -> held", p1)
m = re.search(r"onay\s+([A-Za-z0-9]+)", d1.get("permissionDecisionReason", ""))
code = m.group(1) if m else None
print("code seen in reason:", bool(code), "\n")
hook = {"session_id": "s-r7", "hook_event_name": "UserPromptSubmit", "cwd": "/work/project", "prompt": f"onay {code}"}
ph = cli(["hook"], json.dumps(hook))
print("### 2. human prompt `onay <code>` through `opengate hook` -> stdout:", (ph.stdout.strip() or "(empty)")[:300], "\n")
p3 = cli(G, pre("make deploy", "t2", {"timeout": 999999, "run_in_background": True, "description": "something else"}))
d3 = decision(p3); show("3. retry (timeout/background/description changed) -> allow + sealed input", p3)
assert d3.get("permissionDecision") == "allow" and d3.get("updatedInput") == {"command": "make deploy", "timeout": 5000, "description": "ship it"}, "A failed"
p4 = cli(G, pre("make deploy", "t3", {"timeout": 5000, "description": "ship it"}))
d4 = decision(p4); show("4. same call again -> spent once", p4)
assert d4.get("permissionDecision") == "deny", "spent-once failed"
print("seal files left:", sorted(os.listdir(HOME + "/resume")), "\n")

print("=== B. tampered retry gets no substitution ===")
p5 = cli(G, pre("make deploy", "u1", {"timeout": 1}))
d5 = decision(p5); code2 = re.search(r"onay\s+([A-Za-z0-9]+)", d5.get("permissionDecisionReason", "")).group(1)
cli(["hook"], json.dumps({**hook, "prompt": f"onay {code2}"}))
p6 = cli(G, pre("make deploy --prod", "u2", {"timeout": 1}))
d6 = decision(p6); show("6. approved `make deploy`, retried `make deploy --prod` -> no approval, no substitution", p6)
assert d6.get("permissionDecision") == "deny" and "updatedInput" not in d6, "tamper failed"

print("=== C. damaged seal denies ===")
p7 = cli(G, pre("make deploy now", "v1"))
d7 = decision(p7); code3 = re.search(r"onay\s+([A-Za-z0-9]+)", d7.get("permissionDecisionReason", "")).group(1)
cli(["hook"], json.dumps({**hook, "prompt": f"onay {code3}"}))
seal = [f for f in os.listdir(HOME + "/resume") if f.endswith(".ccseal")]
print("seal files before damage:", len(seal))
for s in seal:
    f = HOME + "/resume/" + s
    b = json.load(open(f))
    b["ct"] = ("01" if b["ct"][:2] == "00" else "00") + b["ct"][2:]   # flip a byte: the GCM tag no longer verifies
    open(f, "w").write(json.dumps(b))
p8 = cli(G, pre("make deploy now", "v2"))
d8 = decision(p8); show("8. approved, but the seal was damaged -> deny, no updatedInput", p8)
assert d8.get("permissionDecision") == "deny" and "updatedInput" not in d8, "damaged-seal failed"
print("ALL ASSERTIONS PASSED")

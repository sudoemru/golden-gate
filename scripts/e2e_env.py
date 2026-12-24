"""Environment hygiene for scripts/gate-e2e.py (#231).

The e2e run drives the real built CLI as a process. A raw copy of the operator's
environment carries the phone notifier (OPENGATE_TG_*, Slack/Discord, approve
URL, vault pointers), so a deferred-ask case could send a fake approval to the
live phone. `scrub_env` drops every notifier/credential variable and pins a
scratch HOME (no vault, no config). Tests that need a fake notifier add their
own variables on top (pointing at a local fake server), after this scrub.
"""
import os

BLOCK_PREFIXES = (
    "OPENGATE_", "TELEGRAM_", "TG_", "SLACK_", "DISCORD_", "KAPI_",
    "OPENROUTER_", "ANTHROPIC_", "OPENAI_", "GEMINI_", "GOOGLE_API", "HERMES_",
    "OLLAMA_", "LMSTUDIO_",
)
BLOCK_NAMES = ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME")


def scrub_env(environ, home):
    env = {k: v for k, v in environ.items()
           if not k.startswith(BLOCK_PREFIXES) and k not in BLOCK_NAMES}
    env["HOME"] = str(home)
    env["OPENGATE_HOME"] = str(home)
    return env


def scrub_in_place(home):
    clean = scrub_env(os.environ, home)
    os.environ.clear()
    os.environ.update(clean)

"""The same short conversation in the real Pi with each provider, against the real API with Haiku: tokens per request
and cost. Each run has a prompt that no earlier run has cached. It spends a little quota."""

import json
import os
import subprocess
import sys
import tempfile
import uuid

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TURNS = ["Run `echo alpha` with bash and reply with its output only.", "Reply with the word ok only.",
         "Run `echo beta` with bash and reply with its output only."]


def pi(args, provider, cwd):
    env = {k: os.environ[k] for k in ("HOME", "USER", "PATH", "TERM", "PI_CACHE_RETENTION") if k in os.environ}
    command = ["pi", "--mode", "json", "-p", "--model", f"{provider}/claude-haiku-4-5"]
    if provider == "claude-session":
        # Without --no-extensions, an installed version of the extension runs instead of this one.
        command += ["--no-extensions", "-e", HERE]
    run = subprocess.run([*command, *args], env=env, cwd=cwd, capture_output=True, text=True, timeout=300,
                         stdin=subprocess.DEVNULL)
    rows = []
    for line in run.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        m = event.get("message") or {}
        if event.get("type") == "message_end" and m.get("role") == "assistant":
            rows.append(m)
    if run.returncode or not rows:
        print("exit", run.returncode, run.stderr[-1500:])
    return rows


def report(provider):
    print(f"== {provider}")
    with tempfile.TemporaryDirectory() as cwd, tempfile.TemporaryDirectory() as held:
        nonce = ["--append-system-prompt", f"Run {uuid.uuid4().hex}.", "--session-dir", held]
        rows = pi([*nonce, *TURNS], provider, cwd) + pi([*nonce, "--continue", "Reply with the word ok only."], provider, cwd)
    total = 0
    for m in rows:
        u, text = m["usage"], " ".join(b.get("text") or b.get("name") or "" for b in m["content"] if b["type"] != "thinking")
        total += u["cost"]["total"]
        print(f"  read {u['cacheRead']:6} write {u['cacheWrite']:6} uncached {u['input']:5} out {u['output']:4}  {m['stopReason']:8} {text[:60]!r} {(m.get('errorMessage') or '')[:300]}")
    print(f"  cost at API prices: ${total:.5f}")


for provider in sys.argv[1:] or ["claude-session", "claude-cli"]:
    report(provider)

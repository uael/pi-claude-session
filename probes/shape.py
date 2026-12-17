"""The requests of the extension in the real Pi on Opus, caught by a fake API: no quota."""

import json
import os
import subprocess
import tempfile

from fake import CWD, Fake, broken_prefix

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
fake = Fake()
claude = subprocess.run(["which", "claude"], capture_output=True, text=True).stdout.strip()
# Without --no-extensions, an installed version of the extension runs instead of this one.
with tempfile.TemporaryDirectory() as bin:
    with open(f"{bin}/claude", "w") as f:
        f.write(f'#!/bin/sh\nANTHROPIC_BASE_URL={fake.api} exec {claude} "$@"\n')
    os.chmod(f"{bin}/claude", 0o755)
    env = {k: os.environ[k] for k in ("HOME", "USER")} | {"PATH": f"{bin}:{os.environ['PATH']}", "TERM": "xterm"}
    run = subprocess.run(["pi", "-p", "--no-session", "--no-extensions", "-e", HERE, "--model", "claude-session/claude-opus-5-5", "--thinking", "high",
                          "FIRST", "SECOND"], env=env, cwd=CWD, capture_output=True, text=True, timeout=100, stdin=subprocess.DEVNULL)
print("exit", run.returncode, run.stdout.strip()[-80:], run.stderr.strip()[-300:])
for i, q in enumerate(fake.requests):
    label = next(b["text"] for b in q["system"] if "cc_entrypoint" in b["text"])
    print(i, q["model"], q.get("output_config"), q.get("thinking"), [t["name"] for t in q["tools"]], label[-30:],
          "| prefix kept", not broken_prefix(fake.requests[i - 1], q) if i else "-")

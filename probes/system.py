"""One Pi process after a compaction, whose system prompt changes between two prompts, as when the learnings change,
and that reloads in between, so a new process of claude takes the second prompt: it keeps the system prompt of the session that it resumes,
so the cache holds, and gets the change as an update. Real Pi, fake API, no quota. Its arguments: a package folder to probe
instead of this one, or "-", then more extensions to load."""

import json
import os
import re
import subprocess
import sys
import tempfile
import time

from fake import CWD, Fake, broken_prefix

HERE = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] != "-" else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# More extensions to load beside it, such as one that changes how Pi sends the system prompt.
MORE = [arg for path in sys.argv[2:] for arg in ("-e", path)]
RULE = "export default function (pi: any) {\n  pi.registerCommand('probe-reload', { handler: (_: any, ctx: any) => ctx.reload() })\n  pi.on('before_agent_start', (event: any) => {\n    event.systemPromptOptions.sections.rule = `Rule ${Date.now()}.`\n  })\n}\n"
fake = Fake()
claude = subprocess.run(["which", "claude"], capture_output=True, text=True).stdout.strip()
with tempfile.TemporaryDirectory() as bin:
    with open(f"{bin}/claude", "w") as f:
        f.write(f'#!/bin/sh\nANTHROPIC_BASE_URL={fake.api} exec {claude} "$@"\n')
    os.chmod(f"{bin}/claude", 0o755)
    with open(f"{bin}/rule.ts", "w") as f:
        f.write(RULE)
    env = {k: os.environ[k] for k in ("HOME", "USER")} | {"PATH": f"{bin}:{os.environ['PATH']}", "TERM": "xterm"}
    pi = subprocess.Popen(["pi", "--mode", "rpc", "--session", f"{bin}/session.jsonl", "--no-extensions", "-e", HERE, "-e", f"{bin}/rule.ts", *MORE,
                           "--model", "claude-session/claude-opus-5-5", "--thinking", "high"], env=env, cwd=CWD,
                          stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True)
    for command in ({"type": "prompt", "message": "FIRST"}, {"type": "compact"}, {"type": "prompt", "message": "SECOND"},
                    {"type": "prompt", "message": "/probe-reload"}, {"type": "prompt", "message": "THIRD"}):
        pi.stdin.write(json.dumps(command) + "\n")
        pi.stdin.flush()
        time.sleep(8)
    pi.kill()
first = next(q for q in fake.requests if "SECOND" in str(q["messages"]))
second = next(q for q in fake.requests if "THIRD" in str(q["messages"]))
system = lambda q: " ".join(b["text"] for b in q["system"])
rules = lambda text: re.findall(r"Rule \d+\.", text)
print("requests", len(fake.requests), "| rules in the system prompts:", rules(system(first)), rules(system(second)))
print("prefix kept:", not broken_prefix(first, second), broken_prefix(first, second)[:4])
print("new rules in the messages:", [r for r in rules(str(second["messages"])) if r not in rules(system(first))])

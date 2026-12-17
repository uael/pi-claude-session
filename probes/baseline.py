"""The size of the first request of plain Claude Code, with its own prompt and tools and no setting, plugin or MCP
server of the user, next to the one of the extension in Pi. Characters, fake API, no quota."""

import json
import os
import subprocess
import tempfile

from fake import CWD, Fake

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def size(q):
    return {"system": sum(len(b["text"]) for b in q["system"]), "tools": len(json.dumps(q.get("tools") or [])),
            "messages": len(json.dumps(q["messages"])), "tool count": len(q.get("tools") or [])}


env = {k: os.environ[k] for k in ("HOME", "USER", "PATH")} | {"TERM": "xterm"}
fake = Fake()
subprocess.run(["claude", "-p", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--model", "claude-opus-5-5", "hi"],
               env=env | {"ANTHROPIC_BASE_URL": fake.api, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"},
               cwd=CWD, capture_output=True, timeout=90, stdin=subprocess.DEVNULL)
main = max(fake.requests, key=lambda q: len(json.dumps(q)))
print("plain Claude Code", size(main))
json.dump(main, open(os.path.join(CWD, "plain.json"), "w"))
fake = Fake()
claude = subprocess.run(["which", "claude"], capture_output=True, text=True).stdout.strip()
with tempfile.TemporaryDirectory() as bin:
    with open(f"{bin}/claude", "w") as f:
        f.write(f'#!/bin/sh\nANTHROPIC_BASE_URL={fake.api} exec {claude} "$@"\n')
    os.chmod(f"{bin}/claude", 0o755)
    subprocess.run(["pi", "-p", "--no-session", "-e", HERE, "--model", "claude-session/claude-opus-5-5", "hi"],
                   env=env | {"PATH": f"{bin}:{env['PATH']}"}, cwd=CWD, capture_output=True, timeout=90, stdin=subprocess.DEVNULL)
print("extension in Pi  ", size(fake.requests[0]))
json.dump(fake.requests[0], open(os.path.join(CWD, "pi.json"), "w"))

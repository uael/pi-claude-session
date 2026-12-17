"""Whether Pi runs each tool call that Claude Code runs, once, and no other, and whether both hold the same results: in
the real Pi, with a fake API that calls bash well, by another name, with a broken input, and over a cut connection. No
quota. For a tool that neither knows, each says so in its own words. Usage: refused.py [path of the extension]"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

from fake import Fake, text_of

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
extension = sys.argv[1] if len(sys.argv) > 1 else HERE


class Scripted(Fake):
    """It plays the replies of `script`, then one that tells whether the request holds the message STEER."""
    script = []

    def says(self, body):
        declared = next(t["name"] for t in body.get("tools", []) if t["name"].endswith("bash"))
        other = "bash" if declared != "bash" else "mcp__pi__bash"
        if not self.script:
            return ["steered" if "STEER" in json.dumps(body["messages"]) else "plain"], "end_turn"
        time.sleep(1)
        calls, stop = self.script.pop(0)
        return [({"declared": declared, "other": other}.get(name, name), given) for name, given in calls], stop


def run(label, script, ran, steer=False):
    fake = Scripted()
    fake.script = list(script)
    home = tempfile.mkdtemp()
    try:
        os.mkdir(f"{home}/bin")
        with open(f"{home}/bin/claude", "w") as f:
            f.write(f'#!/bin/sh\nANTHROPIC_BASE_URL={fake.api} ANTHROPIC_API_KEY=none exec {CLAUDE} "$@"\n')
        os.chmod(f"{home}/bin/claude", 0o755)
        env = {"HOME": home, "USER": os.environ["USER"], "TERM": "xterm", "PATH": f"{home}/bin:{os.environ['PATH']}"}
        pi = subprocess.Popen(["pi", "--mode", "rpc", "--no-mcp", "--no-extensions", "-e", extension, "--tools", "bash", "--session-dir",
                               f"{home}/held", "--model", "claude-session/claude-opus-5-5"], env=env, cwd=home,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        late = threading.Timer(25, pi.kill)
        late.start()

        def tell(**command):
            pi.stdin.write(json.dumps(command) + "\n")
            pi.stdin.flush()

        tell(type="prompt", message="GO")
        held, said, steered = {}, "nothing: it hung", not steer
        for line in pi.stdout:
            event = json.loads(line)
            message = event.get("message") or {}
            if event["type"] == "message_update" and not steered:
                steered = True
                tell(type="steer", message="STEER")
            if event["type"] == "message_end" and message.get("role") == "toolResult":
                held[message["toolCallId"]] = known(text_of(message["content"]))
            if event["type"] == "message_end" and message.get("role") == "assistant":
                said = text_of([b for b in message["content"] if b["type"] == "text"]) or message.get("errorMessage", "")
            if event["type"] == "agent_settled":
                break
        late.cancel()
        pi.stdin.close()
        pi.wait()
        marks = open(f"{home}/marks").read().split() if os.path.exists(f"{home}/marks") else []
    finally:
        shutil.rmtree(home, ignore_errors=True)  # claude may still write there
    results = [b for m in fake.requests[-1]["messages"] if isinstance(m["content"], list) for b in m["content"] if b["type"] == "tool_result"]
    told = {b["tool_use_id"]: known(text_of(b["content"])) for b in results}
    good = sorted(marks) == sorted(ran) and held == told and said == ("steered" if steer else "plain")
    print("ok  " if good else "FAIL", f"{label}: ran {marks}, expected {ran}; the last reply is {said!r}")
    for id in {**held, **told}:
        if held.get(id) != told.get(id):
            print(f"       Pi holds {held.get(id)!r}\n       claude   {told.get(id)!r}")
    return good


def known(text):
    return "unknown tool" if re.search("^Tool .* not found$|No such tool available", text) else text.strip()


def mark(name):
    return {"command": f"echo {name} >> marks; echo done {name}"}


CLAUDE = subprocess.run(["which", "claude"], capture_output=True, text=True).stdout.strip()
BROKEN = json.dumps(mark("x"))[:-2]
checks = [
    run("the declared name", [([("declared", mark("a"))], "tool_use")], ["a"]),
    run("two calls, then one", [([("declared", mark("a")), ("declared", mark("b"))], "tool_use"), ([("declared", mark("c"))], "tool_use")], ["a", "b", "c"]),
    run("another name of the tool", [([("other", mark("x"))], "tool_use")], []),
    run("another name, then the declared one", [([("other", mark("x"))], "tool_use"), ([("declared", mark("a"))], "tool_use")], ["a"]),
    run("both names in one reply", [([("declared", mark("a")), ("other", mark("x")), ("declared", mark("b"))], "tool_use")], ["a", "b"]),
    run("an input that is no JSON", [([("declared", BROKEN)], "tool_use")], []),
    run("a reply cut at its longest length", [([("declared", mark("a")), ("declared", BROKEN)], "max_tokens")], ["a"]),
    run("a connection lost in the second call", [([("declared", mark("a")), ("declared", BROKEN)], "cut")], ["a"]),
    run("a message of the user during a call", [([("declared", mark("a"))], "tool_use")], ["a"], steer=True),
    run("a message of the user during a refusal", [([("declared", BROKEN), ("declared", BROKEN)], "tool_use")], [], steer=True),
    run("a message during a call and a refusal", [([("declared", mark("a")), ("declared", BROKEN)], "tool_use")], ["a"], steer=True),
]
sys.exit(not all(checks))

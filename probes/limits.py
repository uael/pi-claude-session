"""The same Pi request waits for the first available subscription or an abort. No real accounts or network API."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

from fake import Fake


class Local(Fake):
    def says(self, body):
        if self.tool and len(self.requests) == 1:
            self.exhaust()
            return [("bash", {"command": "echo once >> marks; echo tool-output"})], "tool_use"
        return ["done"], "end_turn"


def run(mode):
    api = Local()
    api.tool = mode == "tool"
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        agent = root / "agent"
        accounts = agent / "claude-session/accounts"
        accounts.mkdir(parents=True)
        (agent / "settings.json").write_text(json.dumps({"compaction": {"keepRecentTokens": 0}}))
        (agent / "claude-accounts.json").write_text(json.dumps({k: uuid.uuid4().hex for k in ("one", "two")}))
        wrapper = root / "claude"
        # The CLI can also report the limit after Pi already selected an account.
        rejected = {"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "resetsAt": 1}}
        reject = f"if test -f reject; then mv reject rejected; echo '{json.dumps(rejected)}'; exit; fi\n"
        wrapper.write_text(f'#!/bin/sh\n{reject}echo $$ >> pids\nunset CLAUDE_CODE_OAUTH_TOKEN\nANTHROPIC_BASE_URL={api.api} ANTHROPIC_API_KEY={uuid.uuid4().hex} exec "{shutil.which("claude")}" "$@"\n')
        wrapper.chmod(0o700)
        env = {"HOME": work, "USER": os.environ["USER"], "PATH": work + os.pathsep + os.environ["PATH"],
               "PI_OFFLINE": "1", "PI_CODING_AGENT_DIR": str(agent), "TERM": "xterm"}
        repo = sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
        pi = subprocess.Popen(["pi", "--mode", "rpc", "--no-mcp", "--no-extensions", "-e", repo,
                               "--model", "claude-session/claude-opus-5-5", "--tools", "bash"],
                              cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        deadline = threading.Timer(20, pi.kill)
        deadline.start()

        def tell(**cmd):
            pi.stdin.write(json.dumps(cmd) + "\n")
            pi.stdin.flush()

        def mark(name, until):
            pending = accounts / "pending"
            pending.write_text(json.dumps({"until": until}))
            pending.replace(accounts / (name + ".json"))

        try:
            tell(type="get_state")
            replies, notices = [], []

            def exhaust():
                mark("one", time.time() + 3600)
                reset = time.time() + (1.5 if mode == "reset" else 600)
                mark("two", reset)
                return reset

            api.exhaust = exhaust
            for line in pi.stdout:
                event = json.loads(line)
                if event.get("command") == "get_state":
                    if mode == "reject":
                        mark("two", time.time() + 3600)
                        (root / "reject").touch()
                    elif mode not in ("summary", "tool"):
                        reset = exhaust()
                    tell(type="prompt", message="original request")
                if event.get("method") == "setWidget" and event.get("widgetKey") == "claude-session":
                    notices.append(bool(event.get("widgetLines")))
                    if notices[-1]:
                        assert len(api.requests) == int(mode in ("tool", "summary"))
                        if mode in ("available", "summary", "tool", "reject"):
                            mark("one", 0)
                    elif mode == "reset":
                        assert time.time() >= reset
                    if notices[-1] and mode == "abort":
                        tell(type="abort")
                if event["type"] == "message_end" and event["message"]["role"] == "assistant":
                    replies.append(event["message"]["stopReason"])
                if event["type"] == "agent_settled":
                    if mode != "summary":
                        break
                    # A branch must read the last turn from disk. The writer flushes it on exit.
                    writer = int((root / "pids").read_text().splitlines()[0])
                    os.kill(writer, 0)
                    mark("two", time.time() + 3600)
                    (root / "reject").touch()
                    tell(type="compact")
                if event.get("command") == "compact":
                    assert event["success"] and (root / "rejected").exists()
                    try:
                        os.kill(writer, 0)
                    except ProcessLookupError:
                        break
                    raise AssertionError("The original Claude process survived compaction")
            else:
                raise RuntimeError("Pi exited before the request finished")
        finally:
            pi.stdin.close()
            pi.wait(timeout=22)
            deadline.cancel()
        print(mode, replies, "requests", len(api.requests), "wait indicator", notices)
        assert replies == {"abort": ["aborted"], "tool": ["toolUse", "stop"]}.get(mode, ["stop"])
        assert notices == [True, False]
        if mode == "abort":
            assert not api.requests
        else:
            assert len(api.requests) == (2 if mode in ("summary", "tool") else 1)
            assert str(api.requests[0]["messages"]).count("original request") == 1
            if mode == "reject":
                assert (root / "rejected").exists()
            if mode == "tool":
                assert (root / "marks").read_text().split() == ["once"]
                assert "tool-output" in str(api.requests[-1]["messages"][-1])


for case in ("reset", "available", "abort", "tool", "summary", "reject"):
    run(case)

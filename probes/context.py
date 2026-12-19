"""Pi must count every Claude request, but only the last request occupies the context. Uses a local API."""

import json
import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

from fake import Fake


class Retry(Fake):
    def says(self, body):
        # Claude retries a reply with no visible output after a tool call.
        if len(self.requests) == 1:
            return [("bash", {"command": "echo probe"})], "tool_use"
        if len(self.requests) == 2:
            return [], "end_turn"
        return ["visible"], "end_turn"

    def usage(self):
        return {"input_tokens": 2, "output_tokens": 7, "cache_read_input_tokens": 250000 + len(self.requests) * 100,
                "cache_creation_input_tokens": 91}


api = Retry()
repo = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as work:
    wrapper = Path(work, "claude")
    wrapper.write_text(f'#!/bin/sh\nANTHROPIC_BASE_URL={api.api} ANTHROPIC_API_KEY={uuid.uuid4().hex} exec "{shutil.which("claude")}" "$@"\n')
    wrapper.chmod(0o700)
    env = {"HOME": work, "USER": os.environ["USER"], "PATH": work + os.pathsep + os.environ["PATH"],
           "PI_OFFLINE": "1", "PI_CODING_AGENT_DIR": work + "/agent", "TERM": "xterm"}
    Path(work, "agent").mkdir()
    Path(work, "agent/settings.json").write_text(json.dumps({"compaction": {"reserveTokens": 600000, "keepRecentTokens": 1}}))
    session = Path(work, "probe.jsonl")
    run = subprocess.run(["pi", "--mode", "json", "-p", "--session", str(session), "--no-extensions", "-e", str(repo),
                          "--model", "claude-session/claude-opus-5-5", "--tools", "bash", "Run the probe."],
                         cwd=work, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    entries = [json.loads(line) for line in session.read_text().splitlines()]
    replies = [e["message"] for e in entries if e.get("message", {}).get("role") == "assistant"]
    print("requests", len(api.requests), "replies", [(m["stopReason"], m["usage"]["totalTokens"]) for m in replies],
          "compactions", sum(e["type"] == "compaction" for e in entries))
    if replies[-1]["stopReason"] == "error":
        raise RuntimeError("The provider failed to complete the local probe.")
    assert run.returncode == 0 and replies[-1]["stopReason"] == "stop"
    assert len(api.requests) >= 3 and "no visible output" in str(api.requests[2]["messages"])
    assert replies[-1]["usage"]["totalTokens"] == 250400
    assert len(api.requests) == 3 and not any(e["type"] == "compaction" for e in entries)
    usage = [m["usage"] for m in replies] + [e["usage"] for e in entries if e["type"] == "usage"]
    assert sum(u["cacheRead"] for u in usage) == 750600
    assert sum(u["output"] for u in usage) == 21
    assert sum(u["cacheWrite"] for u in usage) == 273
    assert sum(u["input"] for u in usage) == 6
    assert all(u["cost"]["total"] > 0 for u in usage)

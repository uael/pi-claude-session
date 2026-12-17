"""The hard moments of a session in the real Pi, with Haiku and a little quota: a history made by another provider, a
tool loop that is aborted, a message during a tool call, and a compaction. Each prints what its requests read from the
cache and wrote. Usage: scenario.py <provider> [first provider]"""

import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import uuid

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Pi:
    def __init__(self, provider, sessions, cwd, nonce, more=()):
        env = {k: os.environ[k] for k in ("HOME", "USER", "PATH", "TERM", "PI_CACHE_RETENTION") if k in os.environ}
        args = ["pi", "--mode", "rpc", "--model", f"{provider}/claude-haiku-4-5", "--session-dir", sessions,
                "--append-system-prompt", nonce, "-e", HERE, *more]
        if provider == "claude-session":  # else an installed version of the extension runs instead of this one
            args.append("--no-extensions")
        self.p = subprocess.Popen(args, env=env, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True)
        self.events = queue.Queue()
        self.total = 0.0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            self.events.put(json.loads(line))
        self.events.put({"type": "closed"})

    def tell(self, **command):
        self.p.stdin.write(json.dumps(command) + "\n")
        self.p.stdin.flush()

    def until(self, *kinds, command=None, limit=150):
        end = time.time() + limit
        while True:
            event = self.events.get(timeout=max(0.1, end - time.time()))
            m = event.get("message") or {}
            if event["type"] == "message_end" and m.get("role") == "assistant":
                u = m["usage"]
                self.total += u["cost"]["total"]
                text = " ".join(b.get("text") or b.get("name") or "" for b in m["content"] if b["type"] != "thinking")
                print(f"    read {u['cacheRead']:6} write {u['cacheWrite']:6} uncached {u['input']:5} out {u['output']:4} "
                      f"{m['stopReason']:8} {text[:140]!r} {(m.get('errorMessage') or '')[:200]}")
            if event["type"] in ("closed", "extension_error") or event.get("method") == "notify":
                print("   !", json.dumps(event)[:400])
            if event["type"] in kinds and (command is None or event.get("command") == command):
                return event
            if event["type"] == "closed":
                sys.exit(1)

    def ask(self, text):
        self.tell(type="prompt", message=text)
        self.until("agent_settled")

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=20)


provider = sys.argv[1]
nonce = f"Run {uuid.uuid4().hex}. The password of this run is {uuid.uuid4().hex[:8]}."
with tempfile.TemporaryDirectory() as cwd, tempfile.TemporaryDirectory() as sessions:
    if len(sys.argv) > 2:
        print(f"a history made by {sys.argv[2]}")
        first = Pi(sys.argv[2], sessions, cwd, nonce)
        first.ask("Remember the code word PAPAYA. Run `seq 1 2000` with bash and reply with the last line only.")
        first.close()
        print(f"continued by {provider}")
        pi = Pi(provider, sessions, cwd, nonce, ["--continue"])
        pi.ask("Which code word did I give, and which command did you run? One line.")
    else:
        pi = Pi(provider, sessions, cwd, nonce)
        pi.ask("Remember the code word PAPAYA. Run `seq 1 2000; seq 1 2000` with bash, show its whole output with text(), then reply with the last line only.")
    print("aborted in the second call of a loop")
    pi.tell(type="prompt", message="With one bash call each, in separate steps, run `echo one`, then `sleep 30`, then `echo three`.")
    pi.until("tool_execution_end")
    pi.until("tool_execution_start")
    time.sleep(1)
    pi.tell(type="abort")
    pi.until("agent_settled")
    print("after the abort")
    pi.ask("Which of the three commands finished? One line, and call no tool.")
    print("a message during a tool call")
    pi.tell(type="prompt", message="Run `sleep 4; echo slept` with bash, then reply with its output.")
    pi.until("tool_execution_start")
    pi.tell(type="steer", message="Also add the word MANGO to your reply.")
    pi.until("agent_settled")
    print("two long messages, then a compaction")
    for part in ("first", "second"):
        pi.ask(f"This is the {part} log. Reply with the word noted only.\n" + "\n".join(f"{part} {i} {i * 7919 % 10007}" for i in range(4000)))
    pi.tell(type="compact")
    done = pi.until("response", command="compact")
    data = done.get("data") or {}
    print("   ", done.get("success"), done.get("error", ""), "usage", {k: v for k, v in (data.get("usage") or {}).items() if k != "cost"},
          "cost", (data.get("usage") or {}).get("cost", {}).get("total"), "| summary", repr((data.get("summary") or "")[:160]))
    pi.total += (data.get("usage") or {}).get("cost", {}).get("total") or 0
    print("after the compaction")
    pi.ask("Which code word did I give at the start? One word.")
    pi.ask("Run `echo end` with bash and reply with its output only.")
    pi.close()
    print(f"cost of the whole scenario at API prices: ${pi.total:.4f}")

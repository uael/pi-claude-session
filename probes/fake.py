"""A fake Messages API and a custom MCP server around a real `claude`: it records each request that Claude Code
would send, and costs no quota. A probe imports it, runs a conversation and reads the requests."""

import json
import os
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CWD = os.path.join(tempfile.gettempdir(), "pi-claude-session-probe")
os.makedirs(CWD, exist_ok=True)

# Pi's own prompt and tool, the content that each variant must carry.
SYSTEM = "You are a coding assistant.\n" + "Rule: be concise.\n" * 200
TOOL = {
    "name": "codemode",
    "description": "Run JavaScript that calls other tools.\n" + "tools.bash({command}) runs a command.\n" * 20,
    "inputSchema": {"type": "object", "properties": {"code": {"type": "string"}}, "required": ["code"]},
}
QUIET = {
    name: "1"
    for name in (
        "CLAUDE_CODE_DISABLE_BUNDLED_SKILLS",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
        "CLAUDE_CODE_DISABLE_FILE_MENTIONS",
        "CLAUDE_CODE_DISABLE_ATTACHMENTS",
        "CLAUDE_CODE_DISABLE_CLAUDE_MDS",
        "DISABLE_AUTO_COMPACT",
    )
} | {"ENABLE_TOOL_SEARCH": "false", "CLAUDE_CODE_PROMPT_CACHE_TTL": "1h"}


class Fake:
    def __init__(self, hold=0.0, calls_per_reply=1):
        self.hold, self.calls_per_reply = hold, calls_per_reply
        self.requests, self.calls, self.other = [], [], []
        self.api = self._serve(lambda h, b: self._api_post(h, b))
        self.mcp = self._serve(self._mcp_post)

    def _serve(self, post):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_HEAD(self):
                self.reply(200, "text/plain", b"")

            def do_DELETE(self):
                self.reply(200, "text/plain", b"")

            def do_GET(self):
                self.reply(405, "text/plain", b"")

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
                post(self, body)

            def reply(self, code, kind, data):
                self.send_response(code)
                self.send_header("content-type", kind)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{server.server_port}"

    def _mcp_post(self, h, m):
        if "id" not in m:
            return h.reply(202, "text/plain", b"")
        if m["method"] == "initialize":
            result = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}},
                      "serverInfo": {"name": "pi", "version": "0"}}
        elif m["method"] == "tools/list":
            result = {"tools": [TOOL]}
        elif m["method"] == "tools/call":
            self.calls.append(m["params"])
            time.sleep(self.hold)
            result = {"content": [{"type": "text", "text": f"RESULT_{len(self.calls)}"}]}
        else:
            result = {}
        h.reply(200, "application/json", json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}).encode())

    def _api_post(self, h, body):
        if "/v1/messages" not in h.path or "count_tokens" in h.path:
            self.other.append(h.path)
            return h.reply(404, "text/plain", b"")
        self.requests.append(body)
        last = [m for m in body["messages"] if m["role"] == "user"][-1]["content"]
        answered = isinstance(last, list) and any(b.get("type") == "tool_result" for b in last)
        usage = {"input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
        events = [("message_start", {"message": {"id": "msg_" + uuid.uuid4().hex, "type": "message",
                   "role": "assistant", "model": body["model"], "content": [], "stop_reason": None,
                   "stop_sequence": None, "usage": usage}})]
        if answered or not body.get("tools"):
            blocks = [({"type": "text", "text": ""}, {"type": "text_delta", "text": "ok"})]
        else:
            n = len(self.requests)
            blocks = [({"type": "tool_use", "id": f"toolu_{n}_{i}", "name": "mcp__pi__codemode", "input": {}},
                       {"type": "input_json_delta", "partial_json": json.dumps({"code": f"return {i}"})})
                      for i in range(self.calls_per_reply)]
        for i, (block, delta) in enumerate(blocks):
            events += [("content_block_start", {"index": i, "content_block": block}),
                       ("content_block_delta", {"index": i, "delta": delta}), ("content_block_stop", {"index": i})]
        stop = "end_turn" if blocks[0][0]["type"] == "text" else "tool_use"
        events += [("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": usage}),
                   ("message_stop", {})]
        stream = "".join(f"event: {n}\ndata: {json.dumps({'type': n, **d})}\n\n" for n, d in events)
        h.reply(200, "text/event-stream", stream.encode())


class Claude:
    """One `claude` in JSON mode, fed one user turn at a time."""

    def __init__(self, fake, extra=(), env=None, system=SYSTEM, cwd=CWD, session=None, resume=None, model="claude-opus-5-5", effort="low"):
        prompt = os.path.join(CWD, "system.md")
        with open(prompt, "w") as f:
            f.write(system)
        self.session = session or resume or str(uuid.uuid4())
        args = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands",
                "--mcp-config", json.dumps({"mcpServers": {"pi": {"type": "http", "url": fake.mcp, "timeout": 86400000}}}),
                "--tools", "", "--allowedTools", "mcp__pi__codemode", "--system-prompt-file", prompt,
                "--model", model, "--include-partial-messages", *(["--effort", effort] if effort else []),
                *(["--resume", resume] if resume else ["--session-id", self.session]), *extra]
        base = {k: os.environ[k] for k in ("HOME", "USER", "PATH")}
        full = base | {"ANTHROPIC_BASE_URL": fake.api, "CLAUDE_CODE_MAX_RETRIES": "0"} | QUIET | (env or {})
        self.p = subprocess.Popen(args, env={k: v for k, v in full.items() if v is not None}, cwd=cwd,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def turn(self, text):
        line = {"type": "user", "message": {"role": "user", "content": text}, "client_composed": True}
        self.p.stdin.write(json.dumps(line) + "\n")
        self.p.stdin.flush()
        self.usage, self.ids = [], []
        for out in self.p.stdout:
            event = json.loads(out)
            inner = event.get("event") or {}
            if event.get("type") == "assistant":
                self.ids.append(event.get("uuid"))
            if inner.get("type") == "message_start":
                self.usage.append(dict(inner["message"]["usage"]))
            elif inner.get("type") == "message_delta":
                self.usage[-1].update(inner.get("usage") or {})
            elif event.get("type") == "rate_limit_event":
                self.limit = event["rate_limit_info"]
            elif event.get("type") == "result":
                return event
        raise RuntimeError("claude ended: " + self.p.stderr.read()[-2000:])

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=60)


def show(label, claude):
    """One line per request of the last turn: what was read from the cache, what was written, and for how long."""
    for u in claude.usage:
        made = u.get("cache_creation") or {}
        print(f"  {label:34} read {u.get('cache_read_input_tokens', 0):6} write {u.get('cache_creation_input_tokens', 0):6}"
              f" (1h {made.get('ephemeral_1h_input_tokens', '?')}) uncached {u.get('input_tokens', 0):5} out {u.get('output_tokens', 0):4}")


def text_of(content):
    return content if isinstance(content, str) else "".join(b.get("text", "") for b in content)


def plain(message):
    """A message as the API reads it: no cache mark, and a string is one text block."""
    content = message["content"]
    if isinstance(content, str):
        content = [{"type": "text", "text": content}]
    return message["role"], [{k: v for k, v in b.items() if k != "cache_control"} for b in content]


def broken_prefix(before, after):
    """What of the request `before` the request `after` no longer starts with, or an empty list."""
    broken = []
    if [b["text"] for b in before["system"]] != [b["text"] for b in after["system"]]:
        broken.append("system")
    if before.get("tools") != after.get("tools"):
        broken.append("tools")
    a, b = [plain(m) for m in before["messages"]], [plain(m) for m in after["messages"]]
    broken += [f"message {i}" for i in range(len(a)) if i >= len(b) or a[i] != b[i]]
    return broken


def injected(request, *mine):
    """The texts of a request's messages that the harness did not write."""
    out = []
    for m in request["messages"]:
        for _, blocks in [plain(m)]:
            out += [b["text"] for b in blocks if b.get("type") == "text" and b["text"] not in mine]
    return out

"""How much of a large tool result reaches the model, with and without the limit that the tool declares. Fake API, no
quota."""

import fake as probe
from fake import Claude, Fake, text_of

LIMIT = {"anthropic/maxResultSizeChars": 500_000}


class Large(Fake):
    size = 0

    def _mcp_post(self, h, m):
        if m.get("method") != "tools/call":
            return super()._mcp_post(h, m)
        body = {"content": [{"type": "text", "text": "x" * self.size}]}
        h.reply(200, "application/json", probe.json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": body}).encode())


for label, meta in (("no limit declared", None), ("limit declared", LIMIT)):
    probe.TOOL.pop("_meta", None)
    if meta:
        probe.TOOL["_meta"] = meta
    for size, calls in ((40_000, 1), (90_000, 1), (400_000, 1), (600_000, 1), (90_000, 4)):
        server = Large(calls_per_reply=calls)
        server.size = size
        claude = Claude(server, env={"MAX_MCP_OUTPUT_TOKENS": "1000000"})
        claude.turn("GO")
        claude.close()
        results = [b for b in server.requests[-1]["messages"][-1]["content"] if b.get("type") == "tool_result"]
        print(f"{label:18} {calls} x {size:7,} chars: the model gets", [len(text_of(b["content"])) for b in results])

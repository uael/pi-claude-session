"""Whether Claude Code waits for a tool that takes long, as a Pi tool can. Fake API, no quota."""

import sys
import time

from fake import Claude, Fake

seconds = float(sys.argv[1])
fake = Fake(hold=seconds)
claude = Claude(fake)
started = time.monotonic()
result = claude.turn("FIRST")
claude.close()
answer = [b for m in fake.requests[-1]["messages"] if isinstance(m["content"], list) for b in m["content"] if b.get("type") == "tool_result"]
print(f"held {seconds:.0f}s: waited {time.monotonic() - started:.0f}s, tool calls {len(fake.calls)}, result {result.get('subtype')},",
      "tool_result", str(answer[-1].get("content"))[:200] if answer else None, "error" if answer and answer[-1].get("is_error") else "")

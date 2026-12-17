"""How Claude Code passes on a user message that arrives while a tool runs, and what tells that it took the message.
Fake API, no quota."""

import json
import time

from fake import Claude, Fake

fake = Fake(hold=3)
claude = Claude(fake, extra=["--replay-user-messages"])
start, sent = time.monotonic(), None
claude.say("FIRST")
for event in claude.events():
    if event["type"] != "stream_event":
        print(f"{time.monotonic() - start:5.2f}s", event["type"], event.get("subtype") or "", "replay" if event.get("isReplay") else "",
              json.dumps((event.get("message") or {}).get("content"))[:110])
    if event["type"] == "assistant" and "tool_use" in json.dumps(event) and not sent:
        while not fake.calls:
            time.sleep(0.02)
        sent = time.monotonic() - start
        claude.say("STEER")
        print(f"{sent:5.2f}s sent STEER, the tool ends 3 s after its call")
    if event["type"] == "result":
        break
print("in the last request:", "STEER" in json.dumps(fake.requests[-1]), "| requests", len(fake.requests))
claude.close()

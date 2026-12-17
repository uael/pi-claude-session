"""Whether a turn that is killed in the middle of its tool calls can resume after its last tool result, with the same
prefix. Fake API, no quota."""

import json
import time

from fake import Claude, Fake, broken_prefix

fake = Fake()
reply = fake._api_post
one = Claude(fake)
one.turn("FIRST")
# The second turn calls a tool, and the process is killed while the next reply is awaited.


def hang(h, body):
    last = [m for m in body["messages"] if m["role"] == "user"][-1]["content"]
    if isinstance(last, list) and any(b.get("type") == "tool_result" for b in last):
        fake.requests.append(body)
        time.sleep(5)
        return None
    return reply(h, body)


fake._api_post = hang

line = {"type": "user", "message": {"role": "user", "content": "SECOND"}, "client_composed": True}
one.p.stdin.write(json.dumps(line) + "\n")
one.p.stdin.flush()
at = None
for out in one.p.stdout:
    event = json.loads(out)
    if event.get("type") == "user" and "tool_result" in json.dumps(event.get("message")):
        at = event["uuid"]
        break
time.sleep(0.5)
one.p.terminate()
one.p.wait(timeout=30)
held = fake.requests[-1]
print("killed after the tool result", at, "| messages sent so far", len(held["messages"]))
for label, extra in (("resume", []), ("resume at the tool result", ["--fork-session", "--resume-session-at", at])):
    fake._api_post = reply
    before = len(fake.requests)
    two = Claude(fake, resume=one.session, extra=extra)
    try:
        result = two.turn("THIRD")
    except RuntimeError as error:
        print(label, "failed", str(error)[-300:])
        continue
    two.close()
    now = fake.requests[before]
    print(label, "| prefix kept", not broken_prefix(held, now), broken_prefix(held, now)[:4], "| tail",
          json.dumps(now["messages"][len(held["messages"]) - 1:])[:700])

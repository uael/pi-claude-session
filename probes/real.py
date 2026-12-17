"""The same conversations against the real API with Haiku: what each way of holding a conversation reads from the
cache and what it writes. It spends a little quota."""

import sys
import uuid

from fake import CWD, Claude, Fake, SYSTEM, show

NONCE = uuid.uuid4().hex  # a prompt that no earlier run has cached
PROMPT = f"Run {NONCE}.\n" + SYSTEM * 3
REAL = {"ANTHROPIC_BASE_URL": None}
ASK = "Call codemode once with code `return 1`, then reply with its result only."
AGAIN = "Reply with the word ok only."


def start(fake, **how):
    env = REAL | how.pop("env", {})
    return Claude(fake, env=env, system=how.pop("system", PROMPT), model="haiku", effort=None, **how)


def turn(claude, text, label):
    result = claude.turn(text)
    if result.get("is_error"):
        sys.exit(f"{label}: {result}")
    show(label, claude)


fake = Fake()
print("one process, then the same session resumed by a new process")
one = start(fake)
turn(one, ASK, "first turn, with a tool call")
turn(one, AGAIN, "second turn, same process")
one.close()
two = start(fake, resume=one.session)
turn(two, AGAIN, "third turn, resumed process")
two.close()

print("a second session with the same prompt and tool")
other = start(fake)
turn(other, ASK, "its first turn")
other.close()
print("limit:", other.limit.get("status"), "overage", other.limit.get("isUsingOverage"), other.limit.get("unifiedWindows", {}).get("seven_day"))

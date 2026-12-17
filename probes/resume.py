"""Whether a later process still sends the same prefix: after a restart, on another day, at another effort, and from
an earlier point of the conversation (a branch). Fake API, no quota."""

from fake import Claude, Fake, broken_prefix

fake = Fake()
one = Claude(fake)
one.turn("FIRST")
branch_point = one.ids[-1]
first_end = fake.requests[-1]
one.turn("SECOND")
one.close()
last = fake.requests[-1]


def resumed(label, against, **how):
    before = len(fake.requests)
    claude = Claude(fake, resume=one.session, **how)
    result = claude.turn("THIRD")
    claude.close()
    if len(fake.requests) == before:
        print(f"{label}: no request ({result.get('result') or result})"[:300])
        return
    now = fake.requests[before]
    broken = broken_prefix(against, now)
    print(f"{label}: prefix kept {not broken} {broken[:4]} | messages {len(now['messages'])}, effort {now.get('output_config')}")


resumed("restart", last)
resumed("restart on another day", last, env={"CLAUDE_CODE_OVERRIDE_DATE": "2027-03-01"})
resumed("restart at another effort", last, extra=["--effort", "high"], effort=None)
resumed("branch after the first turn", first_end, extra=["--fork-session", "--resume-session-at", branch_point])
env = [b for m in last["messages"] if m["role"] == "system" for b in [str(m["content"])]]
print("dates in the added blocks:", [w for t in env for w in t.split() if w.startswith("20") and "-" in w][:5])

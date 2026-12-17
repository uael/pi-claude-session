"""What Claude Code adds to a conversation, per variant of its documented flags. Fake API, no quota."""

from fake import Claude, Fake, QUIET, SYSTEM, injected, text_of

VARIANTS = {
    "base": {},
    "exclude dynamic sections": {"extra": ["--exclude-dynamic-system-prompt-sections"]},
    "safe mode": {"extra": ["--safe-mode"]},
    "no git instructions": {"env": {"CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS": "1"}},
    "simple system prompt": {"env": {"CLAUDE_CODE_SIMPLE": "1"}},
    "no environment info": {"env": {"CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO": "1"}},
}

for name, how in VARIANTS.items():
    fake = Fake()
    claude = Claude(fake, **how)
    try:
        for turn in ("FIRST", "SECOND"):
            claude.turn(turn)
        claude.close()
    except Exception as error:
        print(f"{name}: failed: {str(error)[-200:]!r}")
        claude.p.kill()
        continue
    if not fake.requests:
        print(f"{name}: no request")
        continue
    last = fake.requests[-1]
    added = injected(last, "FIRST", "SECOND", "ok")
    system = [len(b["text"]) for b in last["system"]]
    print(f"{name}: requests {len(fake.requests)}, other calls {fake.other}, system {system}, "
          f"tools {[t['name'] for t in last['tools']]}, added chars {sum(map(len, added))}, "
          f"body keys {sorted(set(last) - {'messages', 'system', 'tools'})}")
    if name == "base":
        for text in added:
            print("    added:", repr(text[:700]))
        print("    context_management:", last.get("context_management"), "| thinking:", last.get("thinking"),
              "| max_tokens:", last.get("max_tokens"), "| output_config:", last.get("output_config"))

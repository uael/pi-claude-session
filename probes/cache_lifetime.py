"""From the Claude Code transcripts of this Mac: the idle gaps between two requests of a conversation, and what
each cache lifetime would have cost on the same requests, in input-token equivalents."""
import calendar, glob, json, os, time
now = time.time(); convs = []
for f in glob.glob(os.path.expanduser("~/.claude/projects/**/*.jsonl"), recursive=True):
    try:
        if now - os.path.getmtime(f) > 21 * 86400: continue
        reqs, seen = [], set()
        for l in open(f, errors="ignore"):
            if '"usage"' not in l: continue
            try: e = json.loads(l)
            except ValueError: continue
            m = e.get("message") or {}
            if e.get("type") != "assistant" or m.get("id") in seen or not e.get("timestamp"): continue
            seen.add(m.get("id")); u = m.get("usage") or {}
            t = calendar.timegm(time.strptime(e["timestamp"][:19], "%Y-%m-%dT%H:%M:%S"))
            prefix = u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0) + u.get("input_tokens", 0)
            if prefix: reqs.append((t, prefix, u.get("output_tokens", 0), u.get("cache_read_input_tokens", 0), u.get("cache_creation_input_tokens", 0), u.get("input_tokens", 0), m.get("model", "")))
    except OSError: continue
    if len(reqs) > 1: convs.append(reqs)
gaps = [b[0] - a[0] for c in convs for a, b in zip(c, c[1:])]
for lo, hi in [(0, 300), (300, 3600), (3600, 10**9)]:
    print(f"gap {lo}-{hi}s: {100*sum(lo<=g<hi for g in gaps)/len(gaps):.2f}%")
def cost(ttl, write, read):
    total = 0.0
    for c in convs:
        prev = None
        for t, prefix, *_ in c:
            if prev is None or t - prev[0] > ttl or prefix < prev[1]: total += prefix * write          # cold: write it all
            else: total += prev[1] * read + (prefix - prev[1]) * write                                # warm: read, write the new part
            prev = (t, prefix)
    return total
print("conversations", len(convs), "requests", sum(map(len, convs)))
for read in (0.025, 0.05, 0.1):
    five, hour = cost(300, 1.25, read), cost(3600, 2.0, read)
    print(f"read price {read}x: 5 min = {five/1e6:.0f}M, 1 hour = {hour/1e6:.0f}M, 1 hour / 5 min = {hour/five:.3f}")

rows = [r for c in convs for r in c]
opus = [r for r in rows if "opus" in r[6] or "fable" in r[6]] or rows
read, write, raw, out = (sum(r[i] for r in opus) for i in (3, 4, 5, 2))
parts = {"cache reads": read * 0.05, "cache writes": write * 1.6, "uncached input": raw, "output": out * 5}
total = sum(parts.values())
print("share of API-equivalent cost:", {k: f"{100*v/total:.0f}%" for k, v in parts.items()})
prefixes = sorted(r[1] for r in opus)
print("context size per request, median and 90th percentile:", prefixes[len(prefixes)//2], prefixes[int(len(prefixes)*.9)])
for window in (200_000, 400_000):
    over = sum(r[3] - min(r[3], window) for r in opus)
    print(f"cache reads above {window}: {100*over*0.05/total:.0f}% of the whole cost")

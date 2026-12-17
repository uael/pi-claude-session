"""What a compaction window would have cost on the real conversations of this Mac: each request reads the context
and writes what is new, and a context past the window is summarized and restarted. Input-token equivalents at API
price ratios (read 0.05, write 2 for an hour of cache, output 5). The loss of detail is not counted."""

import contextlib
import io
import runpy

with contextlib.redirect_stdout(io.StringIO()):
    convs = runpy.run_path("cache_lifetime.py")["convs"]

READ, WRITE, OUT = 0.05, 2.0, 5.0
SUMMARY, KEPT = 4_000, 20_000  # tokens of a summary, and the recent tokens that stay (Pi's default)


def cost(window):
    total, compactions = 0.0, 0
    for conversation in convs:
        context, before = 0, 0
        for _, prefix, output, *_, model in conversation:
            if "opus" not in model and "fable" not in model:
                continue
            grown = prefix - before if prefix >= before else prefix  # its own compaction starts anew
            context = prefix if not context or prefix < before else context + grown
            before = prefix
            if window and context > window:
                total += context * READ + SUMMARY * OUT
                context, grown, compactions = SUMMARY + KEPT, SUMMARY + KEPT, compactions + 1
            total += (context - min(grown, context)) * READ + min(grown, context) * WRITE + output * OUT
    return total, compactions


whole, _ = cost(None)
print(f"as it ran: {whole/1e6:.0f}M")
for window in (100_000, 150_000, 200_000, 300_000, 400_000, 600_000):
    total, compactions = cost(window)
    print(f"compact at {window:7}: {total/1e6:.0f}M, {100*(1-total/whole):4.1f}% less, {compactions} compactions")

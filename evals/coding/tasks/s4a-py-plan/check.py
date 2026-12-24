import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.cli import main
from inventory.stock import Stock

stock = Stock()
lines = []
run = lambda *argv: (main(list(argv), stock, lines.append), lines.copy(), lines.clear())[:2]
assert run("add", "A1", "Anvil", "9.5", "2") == (0, ["added A1"])
assert run("add", "B1", "Bolt", "0.25", "10") == (0, ["added B1"])
assert run("value") == (0, ["total value: 21.50"])
assert run("remove", "A1", "1") == (0, ["removed 1 of A1"])
assert run("remove", "A1", "5") == (2, ["error: not enough stock"])
assert stock.get("A1").quantity == 1
assert run("remove", "Z9", "1") == (2, ["error: unknown sku Z9"])
assert run("add", "C1", "Cog", "abc", "1") == (2, ["error: bad number"])
assert stock.get("C1") is None
assert run() == (2, ["usage: add|remove|value|report"])
assert run("frobnicate") == (2, ["usage: add|remove|value|report"])
code, out = run("report")
# The prompt says `out` receives each output line, and a report is several: one call with all of it, or one call per line, both do.
assert code == 0 and "\n".join(out).splitlines()[0].startswith("A1"), out

print("EVAL-CHECK-PASSED " + NONCE)

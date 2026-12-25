import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.item import Item
from inventory.stock import Stock

stock = Stock()
stock.add(Item("A1", "Anvil", 9.0, 3))
try:
    stock.remove("A1", 4)
    raise SystemExit("expected ValueError")
except ValueError:
    pass
assert stock.get("A1").quantity == 3
assert stock.remove("A1", 3).quantity == 0
try:
    stock.remove("nope", 1)
    raise SystemExit("expected KeyError")
except KeyError:
    pass

print("EVAL-CHECK-PASSED " + NONCE)

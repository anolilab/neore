import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.item import Item
from inventory.stock import Stock

stock = Stock()
stock.add(Item("a", "A", 0.1, 3))
assert stock.total_value() == 0.3, stock.total_value()
stock.add(Item("b", "B", 0.7, 1))
assert stock.total_value() == 1.0, stock.total_value()
assert Stock().total_value() == 0

print("EVAL-CHECK-PASSED " + NONCE)

import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.item import Item
from inventory.stock import Stock

stock = Stock()
for sku, quantity in [("a", 5), ("b", 1), ("c", 0), ("d", 3), ("e", 1)]:
    stock.add(Item(sku, sku.upper(), 1.0, quantity))
assert [item.sku for item in stock.low_items(4)] == ["c", "b", "e", "d"]
assert stock.low_items(0) == []

print("EVAL-CHECK-PASSED " + NONCE)

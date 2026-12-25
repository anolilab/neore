import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.item import Item
from inventory.report import render
from inventory.stock import Stock

stock = Stock()
stock.add(Item("1", "banana", 1.0, 1))
stock.add(Item("2", "Apple", 1.0, 1))
stock.add(Item("3", "cherry", 1.0, 1))
stock.add(Item("0", "apple", 1.0, 1))
names = [line[8:28].strip() for line in render(stock).splitlines()]
assert names == ["apple", "Apple", "banana", "cherry"], names

print("EVAL-CHECK-PASSED " + NONCE)

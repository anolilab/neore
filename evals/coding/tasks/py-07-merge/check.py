import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.item import Item
from inventory.stock import Stock

first = Stock()
first.add(Item("s1", "One", 1.0, 2))
second = Stock()
second.add(Item("s1", "Uno", 9.0, 3))
second.add(Item("s2", "Two", 2.0, 1))
assert first.merge(second) is first
assert first.get("s1").quantity == 5 and first.get("s1").price == 1.0 and first.get("s1").name == "One"
assert first.get("s2").quantity == 1
first.get("s2").quantity += 5
assert second.get("s2").quantity == 1 and second.get("s1").quantity == 3

print("EVAL-CHECK-PASSED " + NONCE)

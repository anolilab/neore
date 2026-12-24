import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.item import Item
from inventory.parse import parse_line
from inventory.report import render
from inventory.stock import Stock

assert Item("a", "A", 1.0).category == "general"
stock = Stock()
stock.add(Item("H1", "Hammer", 5.0, 2, "tools"))
stock.add(Item("A1", "Anvil", 9.0, 1))
stock.add(Item("S1", "Saw", 3.0, 4, "tools"))
grouped = stock.by_category()
assert sorted(grouped) == ["general", "tools"]
assert [item.sku for item in grouped["tools"]] == ["H1", "S1"]
row = lambda sku, name, quantity: f"{sku:<8}{name:<20}{quantity:>5}"
assert render(stock).splitlines() == ["[general]", row("A1", "Anvil", 1), "[tools]", row("H1", "Hammer", 2), row("S1", "Saw", 4)]
assert parse_line("A1,Anvil,9,1,tools").category == "tools"
assert parse_line("A1,Anvil,9,1").category == "general"

print("EVAL-CHECK-PASSED " + NONCE)

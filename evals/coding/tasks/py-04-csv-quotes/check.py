import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.parse import parse_line

item = parse_line('W1,"Widget, large",9.5,3')
assert (item.sku, item.name, item.price, item.quantity) == ("W1", "Widget, large", 9.5, 3)
item = parse_line("A1, Bolt ,0.25,100")
assert (item.sku, item.name, item.price, item.quantity) == ("A1", "Bolt", 0.25, 100)

print("EVAL-CHECK-PASSED " + NONCE)

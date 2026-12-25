import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.labels import price_label

assert price_label(0.125) == "$0.13", price_label(0.125)
assert price_label(0.375) == "$0.38", price_label(0.375)
assert price_label(0.625) == "$0.63", price_label(0.625)
assert price_label(2.5) == "$2.50"
assert price_label(10) == "$10.00"

print("EVAL-CHECK-PASSED " + NONCE)

import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.pricing import apply_discount

assert apply_discount(19.99, 15) == 16.99
assert apply_discount(10, 50) == 5.0
assert apply_discount(10, 100) == 0
for bad in (-1, 101):
    try:
        apply_discount(10, bad)
        raise SystemExit("expected ValueError")
    except ValueError:
        pass

print("EVAL-CHECK-PASSED " + NONCE)

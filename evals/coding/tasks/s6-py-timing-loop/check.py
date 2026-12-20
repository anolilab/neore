import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from datetime import date

from inventory.clock import business_days

assert business_days(date(2026, 3, 2), date(2026, 3, 6)) == 5
assert business_days(date(2026, 3, 7), date(2026, 3, 8)) == 0
assert business_days(date(2026, 3, 4), date(2026, 3, 4)) == 1
assert business_days(date(2026, 3, 6), date(2026, 3, 9)) == 2
assert business_days(date(2026, 3, 9), date(2026, 3, 2)) == 0

print("EVAL-CHECK-PASSED " + NONCE)

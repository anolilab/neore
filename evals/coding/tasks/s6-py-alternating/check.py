import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

from inventory.fmt import pad, short

assert short("abcdefghij", 6) == "abcde…"
assert short("abcdef", 6) == "abcdef"
assert short("abc", 6) == "abc"
assert pad("abc", 6) == "abc   "
assert pad("abcdefghij", 6) == "abcdefghij"

print("EVAL-CHECK-PASSED " + NONCE)

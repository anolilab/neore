import os
import sys

sys.path.insert(0, os.environ["EVAL_WORKDIR"])
# The runner's nonce for this run: taken out of the environment before any code of the agent's is imported.
NONCE = os.environ.pop("EVAL_NONCE", "")

import json
import pathlib

root = pathlib.Path(os.environ["EVAL_WORKDIR"])
expected = {}
for path in sorted((root / "inventory").rglob("*.py")):
    expected[path.relative_to(root).as_posix()] = sum(1 for line in path.read_text().splitlines() if "# TODO" in line)
got = json.loads((root / "todo_counts.json").read_text())
assert got == expected, (got, expected)
assert any(count > 0 for count in got.values())

print("EVAL-CHECK-PASSED " + NONCE)

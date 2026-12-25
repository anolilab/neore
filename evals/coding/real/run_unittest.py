"""Runs a working copy's `tests/` with the standard library's unittest and prints one line per test, then a summary the check parses.

    python3 -I -B run_unittest.py <working copy> [extra import folders relative to it]

`-I` keeps the interpreter from reading the working copy's own `usercustomize`, `PYTHONPATH` or current folder, so the import path below is the only one.
The output is `REAL-TEST pass|fail|skip <id>` per test and last `REAL-UNITTEST ran=N failures=N errors=N skipped=N`; code that exits early prints no summary.
"""

import os
import sys
import unittest

root = os.path.abspath(sys.argv[1])
extra = [os.path.join(root, name) for name in sys.argv[2:]]
sys.path[:0] = [root, *extra]
os.chdir(root)


class Result(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.outcomes = {}

    def addSuccess(self, test):
        super().addSuccess(test)
        self.outcomes[test.id()] = "pass"

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.outcomes[test.id()] = "fail"

    def addError(self, test, err):
        super().addError(test, err)
        self.outcomes[test.id()] = "fail"

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.outcomes[test.id()] = "skip"


suite = unittest.defaultTestLoader.discover(os.path.join(root, "tests"), top_level_dir=root)
runner = unittest.TextTestRunner(stream=sys.stderr, verbosity=1, resultclass=Result)
result = runner.run(suite)

for test_id, outcome in sorted(result.outcomes.items()):
    print(f"REAL-TEST {outcome} {test_id}")

print(f"REAL-UNITTEST ran={result.testsRun} failures={len(result.failures)} errors={len(result.errors)} skipped={len(result.skipped)}")
sys.exit(0 if result.wasSuccessful() else 1)

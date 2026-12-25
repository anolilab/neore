"""Runs the named unittest modules of a working copy and ends with one summary line for the check to read.

    python3 -I -B run_unittest.py <working copy> <module> [<module> ...]

`unittest` is imported BEFORE the working copy is put on the path, so a file the agent wrote cannot stand in for the standard library's runner.
"""

import sys
import unittest

workdir, *modules = sys.argv[1:]
sys.path.insert(0, workdir)

suite = unittest.defaultTestLoader.loadTestsFromNames(modules)
result = unittest.TextTestRunner(stream=sys.stdout, verbosity=2).run(suite)

print(
    f"POLYGLOT-UNITTEST ran={result.testsRun} failures={len(result.failures)} "
    f"errors={len(result.errors)} skipped={len(result.skipped)}"
)
sys.exit(0 if result.wasSuccessful() else 1)

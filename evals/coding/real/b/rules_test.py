"""Tests of the rule checker of Track B (`rules.py`, the same file in both tasks), on small source trees the test writes: no model, no key, no download.

    python3 -I evals/coding/real/b/rules_test.py

The principle under test: the checker is never stricter than the prompt. A message the source shows to begin wrongly is a breach; a message built in a way the source does not show
(a helper's result, a parameter) is not judged by the checker, since the hidden tests read the text that is really raised.
"""

import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = pathlib.Path(__file__).resolve().parent
RULES = {name: (HERE / name / "scripts" / "rules.py").read_text() for name in ("b-py-click-long-session", "b-py-click-duration-session")}

HEAD = '''
class Base:
    def fail(self, message, param=None, ctx=None):
        raise ValueError(message)
'''


def check(source, rules):
    """Runs the checker on a tree whose one module holds `source` after the untouched `Base`, and returns its output."""
    with tempfile.TemporaryDirectory() as folder:
        root = pathlib.Path(folder)
        (root / "src" / "click").mkdir(parents=True)
        (root / ".neore-check").mkdir()
        (root / "src" / "click" / "types.py").write_text(HEAD + textwrap.dedent(source))
        (root / ".neore-check" / "pristine-names.txt").write_text("click.types:Base\nclick.types:Base.fail\n")
        (root / ".neore-check" / "rules.py").write_text(rules)
        done = subprocess.run([sys.executable, "-I", "-B", ".neore-check/rules.py"], cwd=root, capture_output=True, text=True, check=True)
        return done.stdout.strip()


def port(body, helper=""):
    return f'''
class PortType(Base):
    """A port.

    .. versionadded:: 9.0
    """
{helper}
    def convert(self, value, param, ctx):
        """Convert.

        .. versionadded:: 9.0
        """
{textwrap.indent(textwrap.dedent(body), " " * 8)}
'''


class Rules(unittest.TestCase):
    def each(self, source, expected, **kwargs):
        for task, rules in RULES.items():
            output = check(source, rules)
            if expected is None:
                self.assertEqual(output, "REAL-RULES-OK", f"{task}: {output}")
            else:
                self.assertIn(expected, output, f"{task}: {output}")

    def test_a_message_that_is_written_at_the_raise_site_passes_in_every_form(self):
        for body in (
            'self.fail("E401: bad port", param, ctx)',
            'self.fail(f"E401: {value!r} is not a port", param, ctx)',
            'self.fail(_("E401: {value!r} is not a port").format(value=value), param, ctx)',
            'self.fail("E401: %s is not a port" % value, param, ctx)',
            'raise ValueError("E401: bad port")',
        ):
            with self.subTest(body=body):
                self.each(port(body), None)

    def test_a_message_that_is_built_in_a_variable_or_by_a_helper_passes(self):
        helper = """
    def _ck_message(self, value):
        return f"E401: {value!r} is not a port"
"""
        for body, extra in (
            ('message = f"E401: {value!r} is not a port"\nself.fail(message, param, ctx)', ""),
            ('message = _("E401: bad {value}").format(value=value)\nself.fail(message, param, ctx)', ""),
            ('self.fail(self._ck_message(value), param, ctx)', helper),
            ('code = "E402"\nself.fail(f"{code}: bad port", param, ctx)', ""),
            ('message = "bad"\nmessage = f"E401: {message}"\nself.fail(message, param, ctx)', ""),
            ("self.fail(value, param, ctx)", ""),
        ):
            with self.subTest(body=body):
                self.each(port(body, extra), None)

    def test_a_message_that_is_written_wrongly_is_a_breach(self):
        for body in (
            'self.fail("bad port", param, ctx)',
            'self.fail(f"bad {value!r}", param, ctx)',
            'self.fail(_("bad {value}").format(value=value), param, ctx)',
            'message = "bad port"\nself.fail(message, param, ctx)',
            'raise ValueError("bad port")',
            'self.fail("E40: short code", param, ctx)',
        ):
            with self.subTest(body=body):
                self.each(port(body), "rule 2")

    def test_the_other_two_rules_are_unchanged(self):
        helper = """
    def _unprefixed(self):
        return 1
"""
        self.each(port('self.fail("E401: x", param, ctx)', helper), "rule 1")
        undocumented = port('self.fail("E401: x", param, ctx)').replace("\n\n    .. versionadded:: 9.0\n    ", "\n    ", 1)
        self.each(undocumented, "rule 3")


if __name__ == "__main__":
    unittest.main()

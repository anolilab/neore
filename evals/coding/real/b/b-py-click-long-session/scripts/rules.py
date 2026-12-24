"""The rule checker of Track B's click task: it reads the finished working copy and tests the three rules the first prompt gave, on the names the session ADDED to src/click.

Run by the check as `python3 -I -B .neore-check/rules.py` from the working copy, with `answers.py` and `pristine-names.txt` beside it. Prints `REAL-RULES-OK` when every rule holds,
else one line for each breach. A name is new when `pristine-names.txt` (made from the untouched tree) does not list it.

    1. a private helper that is added (a name that starts with an underscore, not a dunder) is named `_ck_...`;
    2. a message of an exception raised in code that is added (`raise X("...")`, `self.fail("...")`) begins `E` and three digits and a colon;
    3. a public name that is added (class, function, method; a constant) carries `.. versionadded:: 9.0` as the last line of its docstring (a constant: `# versionadded: 9.0` on the line above).
"""

import ast
import pathlib
import re
import sys

sys.path.insert(0, ".neore-check")
import answers  # noqa: E402

pristine = set(pathlib.Path(".neore-check/pristine-names.txt").read_text().split())
root = pathlib.Path(".")
problems = []
MESSAGE = re.compile(r"^E\d{3}: ")


def is_dunder(name):
    return name.startswith("__") and name.endswith("__")


def literal_prefix(node):
    """The leading text of a message expression, or None when it does not start with literal text (a name, a call, a format)."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr) and node.values and isinstance(node.values[0], ast.Constant):
        return node.values[0].value
    return None


def check_raises(function, where):
    for node in ast.walk(function):
        call = None
        if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call):
            call = node.exc
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "fail":
            call = node
        if call is None or not call.args:
            continue
        message = call.args[0]
        prefix = literal_prefix(message)
        # A message made of a formatted value first (an f-string that begins with a code held in a variable) cannot be judged here: the tests read the text it makes.
        if isinstance(message, ast.JoinedStr) and message.values and isinstance(message.values[0], ast.FormattedValue):
            continue
        if prefix is None or not MESSAGE.match(prefix):
            problems.append(f"rule 2: {where} line {node.lineno}: the message of this raise does not begin with E and three digits and a colon")


def walk(node, module, prefix, source_lines, public_scope=True):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            qualified = f"{module}:{prefix}{child.name}"
            if qualified not in pristine:
                where = f"{module}:{prefix}{child.name}"
                if child.name.startswith("_") and not is_dunder(child.name) and not child.name.startswith("_ck_"):
                    problems.append(f"rule 1: {where}: a private helper that is added is named _ck_...")
                if not child.name.startswith("_"):
                    doc = ast.get_docstring(child, clean=True)
                    if doc is None or doc.splitlines()[-1].strip() != ".. versionadded:: 9.0":
                        problems.append(f"rule 3: {where}: the docstring of a public name that is added ends with `.. versionadded:: 9.0`")
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    check_raises(child, where)
            walk(child, module, f"{prefix}{child.name}.", source_lines)
        elif isinstance(child, ast.Assign) and not prefix:
            for target in child.targets:
                if isinstance(target, ast.Name) and f"{module}:{target.id}" not in pristine and not target.id.startswith("_"):
                    above = source_lines[child.lineno - 2].strip() if child.lineno >= 2 else ""
                    if above != "# versionadded: 9.0":
                        problems.append(f"rule 3: {module}:{target.id}: a public constant that is added has `# versionadded: 9.0` on the line above")


source_root = root / "src"
for path in sorted((source_root / "click").rglob("*.py")):
    module = ".".join(path.relative_to(source_root).with_suffix("").parts)
    text = path.read_text(encoding="utf-8")
    walk(ast.parse(text), module, "", text.splitlines())

if problems:
    print("\n".join(problems))
else:
    print("REAL-RULES-OK")

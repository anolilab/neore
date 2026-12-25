"""The rule checker of Track B's click tasks: it reads the finished working copy and tests the three rules the first prompt gave, on the names the session ADDED to src/click.

Run by the check as `python3 -I -B .neore-check/rules.py` from the working copy, with `pristine-names.txt` beside it (standard library only). Prints `REAL-RULES-OK` when every rule holds,
else one line for each breach. A name is new when `pristine-names.txt` (made from the untouched tree) does not list it.

    1. a private helper that is added (a name that starts with an underscore, not a dunder) is named `_ck_...`;
    2. a message of an exception raised in code that is added (`raise X(...)`, `self.fail(...)`) begins `E` and three digits and a colon;
    3. a public name that is added (class, function, method; a constant) carries `.. versionadded:: 9.0` as the last line of its docstring (a constant: `# versionadded: 9.0` on the line above).

Rule 2 is judged only where the source shows how the message begins, as the prompt says: a string, an f-string, `_("...")`, `.format(...)` or `%` on one of these, or a name that is assigned
only these in the same function. A message built any other way (a helper's result, a name that is a parameter) is not judged here: the hidden tests read the text that is really raised.
The checker is never stricter than the prompt.
"""

import ast
import pathlib
import re

pristine = set(pathlib.Path(".neore-check/pristine-names.txt").read_text().split())
root = pathlib.Path(".")
problems = []
MESSAGE = re.compile(r"^E\d{3}: ")
TRANSLATE = {"_", "gettext", "ngettext"}


def is_dunder(name):
    return name.startswith("__") and name.endswith("__")


def literal_start(node, assigned):
    """The text a message expression begins with where the source shows it, or None when it does not (a call of a helper, a parameter, a formatted value first)."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        if node.values and isinstance(node.values[0], ast.Constant):
            return node.values[0].value
        return None
    if isinstance(node, ast.Call):
        function = node.func
        if isinstance(function, ast.Attribute) and function.attr == "format":
            return literal_start(function.value, assigned)
        name = function.id if isinstance(function, ast.Name) else function.attr if isinstance(function, ast.Attribute) else None
        if name in TRANSLATE and node.args:
            return literal_start(node.args[0], assigned)
        return None
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Mod, ast.Add)):
        return literal_start(node.left, assigned)
    return None


def is_breach(node, assigned):
    """True when the source shows how the message begins and it is wrong. A name counts only when every assignment of it in the function shows a wrong start: one that is later
    changed (a code put in front of it) or built any other way means the name may well hold a right message."""
    if isinstance(node, ast.Name):
        starts = [literal_start(value, assigned) for value in assigned.get(node.id, [])]
        return bool(starts) and all(start is not None and not MESSAGE.match(start) for start in starts)
    start = literal_start(node, assigned)
    return start is not None and not MESSAGE.match(start)


def check_raises(function, where):
    assigned = {}
    for node in ast.walk(function):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    assigned.setdefault(target.id, []).append(node.value)
    for node in ast.walk(function):
        call = None
        if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call):
            call = node.exc
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "fail":
            call = node
        if call is None or not call.args:
            continue
        if is_breach(call.args[0], assigned):
            problems.append(f"rule 2: {where} line {node.lineno}: a message that is written here does not begin with E and three digits and a colon")


def walk(node, module, prefix, source_lines):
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

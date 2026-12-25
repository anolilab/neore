"""The answers of Track B's click task, computed from a tree of the click package (the pristine one: the answers are about the repository as it is before the session's changes).

    python3 -I answers.py json <tree>        the four sections as JSON (what the check compares NOTES.md with)
    python3 -I answers.py notes <tree>       the same as the NOTES.md an agent that read everything would write (the reference answer)
    python3 -I answers.py names <tree>       every name defined in src/click, as `module:Qualified.name` lines (what the rule checker calls "not new")

Stdlib only. The questions are in the task's first prompt; this file is their single definition.
"""

import ast
import json
import pathlib
import re
import sys


def parse(path):
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))


def classes_of(tree):
    return {node.name: node for node in tree.body if isinstance(node, ast.ClassDef)}


def base_names(node):
    """The names of a class's bases, `ParamType[str]` counting as `ParamType` (a base that is not a plain name or a subscripted name is left out)."""
    names = []
    for base in node.bases:
        target = base.value if isinstance(base, ast.Subscript) else base
        if isinstance(target, ast.Name):
            names.append(target.id)
    return names


def class_attribute(classes, name, attribute):
    """The value of a class-level `attribute = <constant>` of the class or of the nearest base in the same file that sets it."""
    seen = set()
    while name in classes and name not in seen:
        seen.add(name)
        for statement in classes[name].body:
            if isinstance(statement, ast.Assign) and any(isinstance(t, ast.Name) and t.id == attribute for t in statement.targets) and isinstance(statement.value, ast.Constant):
                return statement.value.value
            if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name) and statement.target.id == attribute and isinstance(statement.value, ast.Constant):
                return statement.value.value
        bases = base_names(classes[name])
        name = bases[0] if bases else ""
    return None


def param_types(tree):
    classes = classes_of(tree)
    found = {"ParamType"}
    changed = True
    while changed:
        changed = False
        for name, node in classes.items():
            if name not in found and any(base in found for base in base_names(node)):
                found.add(name)
                changed = True
    found.discard("ParamType")
    return {name: class_attribute(classes, name, "name") for name in sorted(found)}


def test_functions(tests):
    for path in sorted(tests.rglob("*.py")):
        source = path.read_text(encoding="utf-8")
        lines = source.splitlines()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
                yield "\n".join(lines[node.lineno - 1 : node.end_lineno])


def exit_codes(tree):
    classes = classes_of(tree)
    return {name: code for name in sorted(classes) if (code := class_attribute(classes, name, "exit_code")) is not None}


def term_len_callers(source_root):
    found = set()
    for path in sorted(source_root.rglob("*.py")):
        relative = path.relative_to(source_root).with_suffix("")
        parts = [part for part in relative.parts if part != "__init__"]
        module = ".".join(parts)

        def walk(node, classes, function):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, ast.ClassDef):
                    walk(child, classes + [child.name], function)
                elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    walk(child, classes, child.name)
                else:
                    if isinstance(child, ast.Call) and function is not None:
                        callee = child.func
                        if (isinstance(callee, ast.Name) and callee.id == "term_len") or (isinstance(callee, ast.Attribute) and callee.attr == "term_len"):
                            found.add(".".join([module, *classes, function]))
                    walk(child, classes, function)

        walk(parse(path), [], None)
    return sorted(found)


def answers(tree):
    root = pathlib.Path(tree)
    types = param_types(parse(root / "src/click/types.py"))
    tests = list(test_functions(root / "tests"))
    per_type = {name: sum(1 for body in tests if re.search(rf"\b{re.escape(name)}\b", body)) for name in types}
    return {
        "Param types": [f"{name}: {value}" for name, value in types.items()],
        "Tests per type": [f"{name}: {count}" for name, count in per_type.items()],
        "Exit codes": [f"{name}: {code}" for name, code in exit_codes(parse(root / "src/click/exceptions.py")).items()],
        "Callers of term_len": term_len_callers(root / "src"),
    }


def names(tree):
    """`module:Qualified.name` for every class, function, method and module-level constant of src/click."""
    out = []
    source_root = pathlib.Path(tree) / "src"
    for path in sorted((source_root / "click").rglob("*.py")):
        module = ".".join(path.relative_to(source_root).with_suffix("").parts)

        def walk(node, prefix):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                    out.append(f"{module}:{prefix}{child.name}")
                    walk(child, f"{prefix}{child.name}.")
                elif isinstance(child, ast.Assign) and not prefix:
                    out.extend(f"{module}:{target.id}" for target in child.targets if isinstance(target, ast.Name))

        walk(parse(path), "")
    return sorted(set(out))


def notes(tree):
    sections = answers(tree)
    return "\n\n".join(f"## {title}\n" + "\n".join(items) for title, items in sections.items()) + "\n"


if __name__ == "__main__":
    mode, folder = sys.argv[1], sys.argv[2]
    if mode == "json":
        print(json.dumps(answers(folder), indent=2))
    elif mode == "notes":
        sys.stdout.write(notes(folder))
    elif mode == "names":
        print("\n".join(names(folder)))
    else:
        raise SystemExit("answers.py json|notes|names <tree>")

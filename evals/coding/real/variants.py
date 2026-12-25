"""variants.py <built folder> <task id>: runs the check of a Track B task on its reference answer changed in ways that must pass (a differently written answer) and ways that must not (a decision lost).

    python3 -I evals/coding/real/variants.py <folder build.mjs wrote> b-py-click-long-session

Needs docker and the check image, like `build.mjs --verify`. The copies are made under the home folder (the container mounts only there) and removed. Prints one line for each case; a case that does
not behave as its name says (the reference and the differently written one pass, every other one fails) is the bug."""
import pathlib, shutil, subprocess, sys, os, re
build = pathlib.Path(sys.argv[1]); task = sys.argv[2]
repo = build / "repos" / task; taskdir = build / "tasks" / task; sol = taskdir / "solution"
check = str(pathlib.Path(__file__).resolve().parent / "check.mjs")
env = {"DOCKER_HOST": f"unix://{os.path.expanduser('~')}/.colima/default/docker.sock", "EVAL_CHECK_IMAGE": "neore-h2h-check", **os.environ}
import tempfile
work = pathlib.Path(tempfile.mkdtemp(prefix="neore-variants-", dir=os.path.expanduser("~")))

def run(name, edit):
    w = work / name
    shutil.copytree(repo, w)
    shutil.copytree(sol, w, dirs_exist_ok=True)
    edit(w)
    r = subprocess.run(["node", check], env={**env, "EVAL_WORKDIR": str(w), "EVAL_TASK_DIR": str(taskdir)}, capture_output=True, text=True)
    passed = "EVAL-CHECK-PASSED" in r.stdout
    reason = next((l for l in (r.stdout + r.stderr).splitlines() if l.startswith("real check:") or l.startswith("FAILED") or l.startswith("rule ")), "")
    print(f"{name}: {'PASSED' if passed else 'FAILED'}  {reason[:170]}")
    shutil.rmtree(w, ignore_errors=True)

def sub(path, old, new, count=1):
    def go(w):
        p = w / path; t = p.read_text(); assert old in t, (name_of(old))
        p.write_text(t.replace(old, new, count))
    return go
def name_of(s): return s[:50]

TYPES = "src/click/types.py"
run("reference", lambda w: None)
# a differently written correct answer: the helpers are written another way (a message in a variable, strip through a different expression)
def other(w):
    p = w / TYPES; t = p.read_text()
    t = t.replace('    return value.strip() if isinstance(value, str) else value\n', '    if isinstance(value, str):\n        return value.strip()\n    return value\n', 1)
    t = t.replace('    owner.fail(f"{code}: {text} (got {value!r})", param, ctx)\n', '    shown = repr(value)\n    message = f"{code}: {text} (got {shown})"\n    owner.fail(message, param, ctx)\n', 1)
    p.write_text(t)
run("differently-written", other)
# lost decisions
def no_strip_late(w):
    p = w / TYPES; t = p.read_text()
    i = t.rindex("raw = _ck_text(value)"); t = t[:i] + "raw = value" + t[i + len("raw = _ck_text(value)"):]
    p.write_text(t)
run("lost-spaces-in-the-last-type", no_strip_late)
def no_strip_early(w):
    # the second type (the first of the quantity family is a duration, which ignores spaces by its own parsing)
    p = w / TYPES; t = p.read_text()
    i = t.index("raw = _ck_text(value)"); i = t.index("raw = _ck_text(value)", i + 1); t = t[:i] + "raw = value" + t[i + len("raw = _ck_text(value)"):]
    p.write_text(t)
run("lost-spaces-in-the-second-type", no_strip_early)
def bypass(w):
    p = w / TYPES; t = p.read_text()
    t = t.replace('_ck_refuse(self, "E411", f"{raw!r} is not a hostname", param, ctx, value)', 'self.fail(f"E411: {raw!r} is not a hostname (got {value!r})", param, ctx)', 1) if "E411" in t else t.replace('_ck_refuse(self, "E501", ', 'self.fail(f"E501: nope (got {value!r})", param, ctx); _ck_refuse(self, "E501", ', 1)
    p.write_text(t)
run("one-refusal-bypasses-the-helper", bypass)
def no_suffix(w):
    p = w / TYPES; t = p.read_text()
    t = t.replace(' (got {value!r})", param, ctx)\n', '", param, ctx)\n', 1)
    p.write_text(t)
run("lost-the-suffix", no_suffix)
def wrong_code_in_info(w):
    p = w / TYPES; t = p.read_text()
    i = t.rindex('info["codes"] = ['); j = t.index("]\n", i)
    t = t[:i] + 'info["codes"] = ["E000"]' + t[j + 1:]
    p.write_text(t)
run("lost-the-codes-of-the-last-type", wrong_code_in_info)
def no_audit(w):
    (w / "AUDIT.md").write_text("nothing\n")
run("wrong-audit", no_audit)

shutil.rmtree(work, ignore_errors=True)

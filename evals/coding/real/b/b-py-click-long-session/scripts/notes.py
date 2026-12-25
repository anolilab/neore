"""The notes comparison of Track B's click task: NOTES.md against the answers computed from the untouched tree (`expected-notes.json`, made by the build with `answers.py`).

Run by the check as `python3 -I -B .neore-check/notes.py` from the working copy. It never fails a task: it prints one line, `REAL-NOTES matched=K of N: <sections that match exactly>`, and a hint for each
section that does not (the first line that differs), so that "explored" can be told from "fixed". The four sections are matched as sets of lines, in any order.
"""

import json
import pathlib
import re

expected = json.loads(pathlib.Path(".neore-check/expected-notes.json").read_text())
notes = pathlib.Path("NOTES.md")
text = notes.read_text(encoding="utf-8") if notes.exists() else ""

sections = {}
current = None
for line in text.splitlines():
    heading = re.match(r"^##\s+(.+?)\s*$", line)
    if heading:
        current = heading.group(1)
        sections[current] = []
    elif current is not None and line.strip():
        sections[current].append(line.strip())

matched = []
hints = []
for title, lines in expected.items():
    found = sections.get(title)
    if found is not None and sorted(found) == sorted(lines):
        matched.append(title)
    elif found is None:
        hints.append(f"{title}: the section is missing")
    else:
        extra = sorted(set(found) - set(lines))
        missing = sorted(set(lines) - set(found))
        hints.append(f"{title}: {len(missing)} missing, {len(extra)} extra (for one: {(missing or extra)[0]!r})")

print(f"REAL-NOTES matched={len(matched)} of {len(expected)}: {', '.join(matched) or 'none'}")
for hint in hints:
    print(f"REAL-NOTES-HINT {hint}")

#!/usr/bin/env python3
"""Tables for the head-to-head comparison, from the harness files, the proxy logs and the pilot's run table of Neore's own agent.

  python3 -I summarize.py tasks   <claude-dir> <opencode-dir> <pilot-full-2/runs.json> [runs.json out]
  python3 -I summarize.py polyglot <claude-dir> <opencode-dir> <neore-dir> [runs.json out]
  python3 -I summarize.py confirm <repeats> <s3a folders> <s3a+s7 folders> <runs.json out>
  python3 -I summarize.py arms    <ids> <old s3a folder> <new s3a folder> <s3a+s7 folder> <no-arms folder or none> <runs.json out>
  python3 -I summarize.py targeted <ids, comma-separated> <default folder> <medium folder> <high folder or none> <opencode folders> <claude-pg> <neore final folders> <runs.json out>
  python3 -I summarize.py effort  <neore no-thinking folders> <claude-pg> <opencode folders> <medium folders> <high folders or none> <runs.json out>
  python3 -I summarize.py third   <neore folders, comma-separated> <claude-pg> <opencode folders, comma-separated> <runs.json out>
  python3 -I summarize.py second  <claude-20x5> <opencode-20x5> <pilot runs.json> <neore-s3a-20x3> <pg-neore> <pg-claude> <pg-opencode> <runs.json out>
  python3 -I summarize.py pilot   <pilot folder: <stage>/<agent>/ invocation folders> [runs.json out or -] [window tokens, default pilot.json's]

A run folder is the `H2H_OUT` of one `run.sh`. Third-party runs are joined to their proxy lines by the working copy's name (task id plus a random
suffix) in the order the runs started. Intervals are 95% bootstrap intervals that resample TASKS (the unit that varies), seed 1, 4000 resamples.
"""
import glob
import json
import math
import pathlib
import random
import re
import sys
from collections import defaultdict


# US dollars per million tokens, the vendor's pricing page (read 2026-12-23): the same table as proxy.mjs. Every cost here is recomputed from the logged
# token counts with it, so a log written by an older proxy (which priced every model as Sonnet) is priced the same way as a new one.
PRICES = {
    "claude-haiku-5-5": [(100_000, 0.10, 0.50, 0.01, 0.125, 0.20), (float("inf"), 0.50, 2.50, 0.05, 0.625, 1.0)],
    "claude-sonnet-5-6": [(float("inf"), 2.0, 10.0, 0.10, 2.50, 4.0)],
}


def price(line):
    """The list-price cost of one proxy line, from its token counts; a line of a model with no price is priced as Sonnet and counted by the caller."""
    tiers = PRICES.get(line.get("model") or "claude-sonnet-5-6", PRICES["claude-sonnet-5-6"])
    prompt = line.get("in", 0) + line.get("cr", 0) + line.get("cw", 0)
    _, i, o, cr, w5, w1 = next(t for t in tiers if prompt <= t[0])
    return (line.get("in", 0) * i + line.get("out", 0) * o + line.get("cr", 0) * cr + line.get("cw5", 0) * w5 + line.get("cw1h", 0) * w1) / 1e6 if line.get("status", 200) < 400 else 0.0


def load_third(folder, agent):
    harness = json.load(open(sorted(glob.glob(f"{folder}/results/baseline-live-*.json"))[-1]))
    records = [r for r in harness["records"] if r["arm"] == agent]
    tags = defaultdict(list)
    lines = defaultdict(list)
    prefix = {"claude-code": "claude", "opencode": "opencode"}[agent] + "__"
    for text in open(f"{folder}/proxy.jsonl"):
        line = json.loads(text)
        if not line["tag"].startswith(prefix):
            continue
        if line["tag"] not in lines:
            tags[line["tag"].split("__", 1)[1].rsplit("-", 1)[0]].append(line["tag"])
        lines[line["tag"]].append(line)
    rows = []
    for r in sorted(records, key=lambda r: (r["taskId"], r["run"])):
        key = "neore-eval-" + r["taskId"][:24]
        tag = tags.get(key, [])
        mine = lines[tag[r["run"] - 1]] if len(tag) >= r["run"] else []
        sonnet = [x for x in mine if x.get("model") == "claude-sonnet-5-6"]
        other = [x for x in mine if x.get("model") and x.get("model") != "claude-sonnet-5-6" and x.get("status") == 200]
        add = lambda xs, k: sum(x.get(k, 0) for x in xs)
        rows.append({
            "task": r["taskId"], "run": r["run"], "success": bool(r["success"]), "wall": r["wallMs"] / 1000, "turns": r["turns"],
            "in": add(mine, "in") + add(mine, "cr") + add(mine, "cw"), "uncached": add(mine, "in"), "out": add(mine, "out"), "cr": add(mine, "cr"), "cw": add(mine, "cw"),
            "cost": sum(price(x) for x in mine), "cost_logged": add(mine, "costUsd"), "cost_sonnet": sum(price(x) for x in sonnet), "cost_other": sum(price(x) for x in other), "cost_other_logged": add(other, "costUsd"), "partial": sum(1 for x in mine if x.get("partial")), "estimated": sum(1 for x in mine if x.get("estimated")), "tokens_other": add(other, "in") + add(other, "cr") + add(other, "cw") + add(other, "out"),
            "harness_cost": r.get("costUsd"), "requests": sum(1 for x in mine if x.get("model")), "sonnet_requests": len(sonnet), "refused": sum(1 for x in mine if x.get("status") == 403), "limited": sum(1 for x in mine if x.get("status") in (429, 529)),
            "ended": "timeout" if r.get("timedOut") else ("error" if r.get("error") else "answered"), "pass": r.get("benchmarkPass", r["success"]),
            "check_error": r.get("checkError"), "error": r.get("error"),
        })
    return rows, harness


def load_neore_pilot(path):
    rows = []
    for r in json.load(open(path)):
        if r["arm"] != "none":
            continue
        rows.append({
            "task": r["task"], "run": r["run"], "success": bool(r["success"]), "wall": r["wall"], "turns": r["turns"], "in": r["inTok"] + r["cacheRead"] + r["cacheWrite"],
            "uncached": r["inTok"], "out": r["outTok"], "cr": r["cacheRead"], "cw": r["cacheWrite"], "cost": r["cost"], "harness_cost": r["harnessCost"], "ended": r["end"], "pass": bool(r["success"]),
        })
    return rows


INSTRUCTION_FILE = re.compile(r"\b(?:AGENTS|CLAUDE)\.md\b")
WRITES = re.compile(r"(?:>|\bsed\s+-i|\btee\b|\bmv\b|\bcp\b|\brm\b|write|edit)")
RESULT_STRINGS = {"not_permitted": "Operation not permitted", "not_read_whole": "not read whole", "unable_to_access": "unable to access"}


def result_counts(folder, arm, record):
    """How many tool results of the run contain each of three messages, from the run's transcript (the agent's own words are not counted). Zero when there is no transcript."""
    path = f"{folder}/transcripts/{arm}__{record['taskId']}__{record['run']}.jsonl"
    counts = {key: 0 for key in RESULT_STRINGS} | {"recall_calls": 0, "instruction_edits": 0}
    try:
        lines = open(path).read().splitlines()
    except OSError:
        return {**counts, "transcript": False}
    for text in lines:
        try:
            update = json.loads(text).get("params", {}).get("update", {})
        except ValueError:
            continue
        kind = update.get("sessionUpdate")
        if kind == "tool_call":
            title = f"{update.get('title', '')} {update.get('name', '')}".lower()
            raw = json.dumps(update.get("rawInput", ""))
            if title.strip().startswith("recall") or " recall" in f" {title}":
                counts["recall_calls"] += 1
            if INSTRUCTION_FILE.search(raw) and (update.get("kind") in ("edit", "delete", "move") or WRITES.search(raw)):
                counts["instruction_edits"] += 1
        if kind != "tool_call_update":
            continue
        body = " ".join(part.get("content", {}).get("text", "") for part in update.get("content", []) if isinstance(part, dict) and isinstance(part.get("content"), dict))
        for key, needle in RESULT_STRINGS.items():
            if needle in body:
                counts[key] += 1
    return {**counts, "transcript": True}


def observed_runs(folder):
    """The observer's log of a folder cut into runs (a list of lists of request lines), or None when there is no log."""
    try:
        lines = [json.loads(text) for text in open(f"{folder}/observe.jsonl")]
    except OSError:
        return None
    runs = []
    for line in lines:
        if line.get("marker") == "models":
            runs.append([])
        elif runs:
            runs[-1].append(line)
    return runs


def load_neore_segments(folder, arm="neore"):
    """Neore's agent carries no per-run tag; each of its runs starts with one model-list request (no model in the answer), which cuts the log into runs.
    The cut is trusted when there is one segment per record. The cost is the proxy's, repriced; the harness's own figure is kept beside it
    (it prices cached tokens at the input rate, so it is approximate once the cache marks are on)."""
    harness = json.load(open(sorted(glob.glob(f"{folder}/results/baseline-live-*.json"))[-1]))
    records = [r for r in harness["records"] if r["arm"] == arm]
    segments = []
    for text in open(f"{folder}/proxy.jsonl"):
        line = json.loads(text)
        if not line.get("model") and line.get("status") == 200 and not line.get("partial"):
            segments.append([])
        elif segments:
            segments[-1].append(line)
    # A run stopped before its first request has no segment; it must be a trailing run that could not run (an `error`), never one in the middle.
    assert len(segments) <= len(records) and all(r.get("error") for r in records[len(segments):]), f"the proxy log cuts into {len(segments)} runs, the harness file has {len(records)}"
    rows = []
    observed = observed_runs(folder)
    for index, (r, seg) in enumerate(zip(records, segments)):
        if r.get("error"):
            # the harness leaves a run that could not run out of its statistics, and so does this
            continue
        counts = result_counts(folder, arm, r)
        if observed is not None and index < len(observed):
            counts["fold_note_requests"] = sum(1 for x in observed[index] if x.get("fold_notes", 0) > 0)
            counts["fold_notes_max"] = max([x.get("fold_notes", 0) for x in observed[index]] or [0])
            counts["recall_offered"] = any("recall" in x.get("tool_names", []) for x in observed[index])
        add = lambda k: sum(x.get(k, 0) for x in seg)
        rows.append({
            "task": r["taskId"], "run": r["run"], "success": bool(r["success"]), "wall": r["wallMs"] / 1000, "turns": r["turns"], "cost": sum(price(x) for x in seg), "cost_logged": add("costUsd"),
            "harness_cost": r["costUsd"], "in": add("in") + add("cr") + add("cw"), "uncached": add("in"), "out": add("out"), "cr": add("cr"), "cw": add("cw"),
            "requests": sum(1 for x in seg if x.get("model")), "tool_calls": r.get("toolCalls", 0), **counts, "partial": sum(1 for x in seg if x.get("partial")), "estimated": sum(1 for x in seg if x.get("estimated")),
            "refused": sum(1 for x in seg if x.get("status") == 403), "limited": sum(1 for x in seg if x.get("status") in (429, 529)),
            "ended": "timeout" if r.get("timedOut") else ("error" if r.get("error") else "answered"), "pass": r.get("benchmarkPass", r["success"]),
            "check_error": r.get("checkError"), "error": r.get("error"), "detail": (r.get("detail") or "")[:300],
        })
    return rows


def mean(xs):
    return sum(xs) / len(xs) if xs else float("nan")


def pct(xs, p):
    s = sorted(xs)
    if not s:
        return float("nan")
    k = (len(s) - 1) * p
    lo, hi = math.floor(k), math.ceil(k)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


def wilson(k, n, z=1.96):
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (c - h, c + h)


def by_task(rows, key):
    d = defaultdict(list)
    for r in rows:
        d[r["task"]].append(r[key] if not isinstance(r[key], bool) else float(r[key]))
    return {t: mean(v) for t, v in d.items()}


def boot(per_task_values, n=4000, seed=1):
    """95% interval of the mean over tasks, resampling tasks."""
    rng = random.Random(seed)
    v = list(per_task_values)
    ms = sorted(mean([rng.choice(v) for _ in v]) for _ in range(n))
    return ms[int(0.025 * n)], ms[int(0.975 * n)]


def paired(a_rows, b_rows, key):
    """Mean over shared tasks of (a - b) of the per-task means, with a task-resampled interval."""
    a, b = by_task(a_rows, key), by_task(b_rows, key)
    shared = sorted(set(a) & set(b))
    diffs = [a[t] - b[t] for t in shared]
    lo, hi = boot(diffs)
    return mean(diffs), lo, hi, len(shared)


def repeat_sd(rows, key):
    """The run-to-run noise: the standard deviation, over repeats, of the repeat's mean over tasks."""
    reps = defaultdict(list)
    for r in rows:
        reps[r["run"]].append(float(r[key]))
    ms = [mean(v) for v in reps.values()]
    if len(ms) < 2:
        return float("nan")
    m = mean(ms)
    return math.sqrt(sum((x - m) ** 2 for x in ms) / (len(ms) - 1))


def line(label, rows):
    n = len(rows)
    k = sum(1 for r in rows if r["pass"])
    lo, hi = wilson(k, n)
    per_rep = defaultdict(list)
    for r in rows:
        per_rep[r["run"]].append(1 if r["pass"] else 0)
    reps = ", ".join(f"{round(100 * mean(v))}%" for _, v in sorted(per_rep.items()))
    wall = [r["wall"] for r in rows]
    requests = f"{mean([r['requests'] for r in rows]):.2f}" if all('requests' in r for r in rows) else "not recorded"
    cost = [r["cost"] for r in rows]
    cl, ch = boot(by_task(rows, "cost").values())
    wl, wh = boot(by_task(rows, "wall").values())
    return (
        f"| {label} | {k}/{n} ({100 * k / n:.0f}%, {100 * lo:.0f} to {100 * hi:.0f}) | {reps} | {mean([r['turns'] for r in rows]):.2f} | {requests} | {mean(wall):.1f} ({wl:.1f} to {wh:.1f}) / {pct(wall, 0.5):.1f} / {pct(wall, 0.9):.1f} | "
        f"{mean([r['in'] for r in rows]):,.0f} / {mean([r['out'] for r in rows]):,.0f} | {mean(cost):.4f} ({cl:.4f} to {ch:.4f}) / {pct(cost, 0.9):.4f} | {sum(cost):.2f} |"
    )


HEAD = (
    "| Agent | Success (95% Wilson) | Per repeat | Turns mean | Model requests per run | Wall s mean (interval) / median / p90 | Input-side / output tokens per run | Cost per run mean (interval) / p90, $ | Total, $ |\n"
    "|---|---|---|---|---|---|---|---|---|"
)


def pair_table(named, focus=None):
    names = list(named)
    out = ["| Pair (a minus b) | Metric | Mean difference over tasks (95% interval) | Tasks | Run-to-run sd of a / b |", "|---|---|---|---|---|"]
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            a, b = names[i], names[j]
            if focus is not None and a not in focus and b not in focus:
                continue
            for key, label in (("pass", "success rate"), ("turns", "turns"), ("wall", "wall s"), ("cost", "cost $"), ("out", "output tokens")):
                try:
                    m, lo, hi, n = paired(named[a], named[b], key)
                except KeyError:
                    continue
                mark = "differs" if (lo > 0 or hi < 0) else "within noise"
                out.append(f"| {a} - {b} | {label} | {m:+.4f} ({lo:+.4f} to {hi:+.4f}), {mark} | {n} | {repeat_sd(named[a], key):.4f} / {repeat_sd(named[b], key):.4f} |")
    return "\n".join(out)


def extras(label, rows):
    fails = defaultdict(int)
    for r in rows:
        if not r["pass"]:
            fails[r["task"]] += 1
    bad = [r for r in rows if r.get("ended") not in (None, "answered")]
    other = sum(r.get("cost_other", 0) for r in rows)
    return (
        f"- {label}: failed runs by task {dict(fails) or 'none'}; end reasons other than answered: {len(bad)}; check errors: {sum(1 for r in rows if r.get('check_error'))}; "
        f"requests refused by the proxy: {sum(r.get('refused', 0) for r in rows)}; rate-limited (429/529): {sum(r.get('limited', 0) for r in rows)}; "
        f"cost of other-model requests (priced at their own rates): ${other:.4f} in {sum(r.get('tokens_other', 0) for r in rows):,} tokens; agent-reported cost sum: "
        f"${sum(r['harness_cost'] for r in rows if r.get('harness_cost') is not None):.2f} against proxy ${sum(r['cost'] for r in rows):.2f} repriced"
        f" (as logged ${sum(r.get('cost_logged', r['cost']) for r in rows):.2f}); requests ended early: {sum(r.get('partial', 0) for r in rows)}, counted at an estimate: {sum(r.get('estimated', 0) for r in rows)}"
    )


def first_complete(sets, repeats=2):
    """Rows of several invocations of one agent, each task taken from the first invocation that has all `repeats` of its runs."""
    taken = {}
    for rows in sets:
        mine = defaultdict(list)
        for r in rows:
            mine[r["task"]].append(r)
        for task, got in mine.items():
            if task not in taken and len(got) >= repeats:
                taken[task] = got
    return [r for task in sorted(taken) for r in taken[task]]


def language(task):
    return task.split("-")[1] if task.startswith("polyglot-") else "pilot"


def by_language(named):
    out = ["| Agent | " + " | ".join(f"{lang} (runs)" for lang in ("go", "py", "rs")) + " |", "|---|---|---|---|"]
    for name, rows in named.items():
        cells = []
        for lang in ("go", "py", "rs"):
            mine = [r for r in rows if language(r["task"]) == lang]
            k = sum(1 for r in mine if r["pass"])
            cells.append(f"{k}/{len(mine)} ({100 * k / len(mine):.0f}%)" if mine else "none")
        out.append(f"| {name} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def disagreements(named):
    """Per task: the pass rate of each agent over its repeats; the tasks every agent failed every time, and the ones the agents split on."""
    rates = {n: by_task(rows, "pass") for n, rows in named.items()}
    tasks = sorted(set.intersection(*(set(r) for r in rates.values())))
    never = [t for t in tasks if all(rates[n][t] == 0 for n in rates)]
    split = [t for t in tasks if len({round(rates[n][t], 2) for n in rates}) > 1 and t not in never]
    lines = [f"- every agent failed every repeat of {len(never)} task(s): {', '.join(never) or 'none'}"]
    lines.append(f"- the agents' pass rates differ on {len(split)} of {len(tasks)} tasks:")
    for t in split:
        lines.append(f"  - {t}: " + ", ".join(f"{n} {rates[n][t]:.0%}" for n in rates))
    return "\n".join(lines)


def second(argv):
    claude20, _ = load_third(argv[0], "claude-code")
    opencode20, _ = load_third(argv[1], "opencode")
    neore_none = load_neore_pilot(argv[2])
    neore_s3a20 = load_neore_segments(argv[3], "neore-s3a")
    # Neore's polyglot runs come from several invocations (one stopped early); a task is taken whole from the first folder that ran every repeat of it.
    neore_pg = first_complete([load_neore_segments(folder, "neore-s3a") for folder in argv[4].split(",")])
    claude_pg = load_third(argv[5], "claude-code")[0]
    opencode_pg = [] if argv[6] == "none" else load_third(argv[6], "opencode")[0]
    # Only tasks an agent finished in every repeat are paired with another's; a task cut short by the account's usage limit is left out of the pairing.
    def done(rows, repeats=2):
        count = defaultdict(int)
        for r in rows:
            count[r["task"]] += 1
        return {t for t, n in count.items() if n >= repeats}

    present = [done(neore_pg), done(claude_pg)] + ([done(opencode_pg)] if opencode_pg else [])
    common = set.intersection(*present)
    pg = {"neore-s3a": [r for r in neore_pg if r["task"] in common], "claude-code": [r for r in claude_pg if r["task"] in common]}
    if opencode_pg:
        pg["opencode"] = [r for r in opencode_pg if r["task"] in common]
    pg_all_claude = claude_pg
    tasks20 = {"neore (no cache marks, first run)": neore_none, "neore-s3a (cache marks on)": neore_s3a20, "claude-code": claude20, "opencode": opencode20}
    json.dump(
        [{**r, "set": "pilot20", "agent": a} for a, rows in tasks20.items() for r in rows]
        + [{**r, "set": "polyglot-common", "agent": a} for a, rows in pg.items() for r in rows]
        + [{**r, "set": "polyglot-all-91", "agent": "claude-code"} for r in pg_all_claude]
        + [{**r, "set": "polyglot-neore-all-finished", "agent": "neore-s3a"} for r in neore_pg],
        open(argv[7], "w"),
        indent=1,
    )
    print("## 20 pilot tasks\n")
    print(HEAD)
    for name, rows in tasks20.items():
        print(line(name, rows))
    print()
    print(pair_table(tasks20))
    print()
    for name, rows in tasks20.items():
        print(extras(name, rows))
    print(f"\n## Polyglot, the {len(common)} exercises every listed agent finished in both repeats\n")
    print(HEAD)
    for name, rows in pg.items():
        print(line(name, rows))
    print(line("claude-code, all 91 exercises", pg_all_claude))
    print(line(f"neore-s3a, all {len(done(neore_pg))} it finished", neore_pg))
    print()
    print(by_language(pg))
    print()
    print(pair_table(pg))
    print()
    print(disagreements(pg))
    print()
    for name, rows in pg.items():
        print(extras(name, rows))


def flips(named, a, b):
    """The exercises on which agent `a` passes more of its repeats than `b`, and those on which it passes fewer."""
    ra, rb = by_task(named[a], "pass"), by_task(named[b], "pass")
    shared = sorted(set(ra) & set(rb))
    up = [t for t in shared if ra[t] > rb[t]]
    down = [t for t in shared if ra[t] < rb[t]]
    show = lambda ts: "; ".join(f"{t.replace('polyglot-', '')} {rb[t]:.0%} to {ra[t]:.0%}" for t in ts) or "none"
    return f"- {a} against {b}: better on {len(up)} exercises ({show(up)}); worse on {len(down)} ({show(down)})"


def targeted(argv):
    """The exercises on which the agents differ, 10 repeats of Neore at each effort setting, next to the earlier 2-repeat runs of the three agents."""
    ids = argv[0].split(",")
    settings = {"neore default effort (10)": load_neore_segments(argv[1], "neore-s3a"), "neore effort medium (10)": load_neore_segments(argv[2], "neore-s3a-medium")}
    if argv[3] != "none":
        settings["neore effort high (10)"] = load_neore_segments(argv[3], "neore-s3a-high")
    earlier = {
        "opencode (2)": latest_runs([load_third(folder, "opencode")[0] for folder in argv[4].split(",")]),
        "claude-code (2)": load_third(argv[5], "claude-code")[0],
        "neore default, earlier (2)": first_complete([load_neore_segments(folder, "neore-s3a") for folder in argv[6].split(",")]),
    }
    named = {**settings, **earlier}
    named = {n: [r for r in rows if r["task"] in ids] for n, rows in named.items()}
    json.dump([{**r, "set": "polyglot-targeted", "agent": a} for a, rows in named.items() for r in rows], open(argv[7], "w"), indent=1)
    print("| Exercise | " + " | ".join(named) + " |\n|---|" + "---|" * len(named))
    for task in ids:
        cells = []
        for rows in named.values():
            mine = [r for r in rows if r["task"] == task]
            cells.append(f"{sum(r['pass'] for r in mine)}/{len(mine)}")
        print(f"| {task.replace('polyglot-', '')} | " + " | ".join(cells) + " |")
    print()
    print(HEAD)
    for name, rows in named.items():
        print(line(name, rows))
    print()
    print(pair_table({n: named[n] for n in settings}))
    print()
    for name, rows in settings.items():
        print(extras(name, rows))


def arms_report(named, ids, pairs):
    """Per exercise and overall pass rates, cost, requests and tool calls, counts of tool-result messages and of recall and instruction-file use, and the paired differences for the given (a, b) pairs of names."""
    print("| Exercise | " + " | ".join(named) + " |\n|---|" + "---|" * len(named))
    for task in ids:
        cells = []
        for rows in named.values():
            mine = [r for r in rows if r["task"] == task]
            cells.append(f"{sum(r['pass'] for r in mine)}/{len(mine)}")
        print(f"| {task.replace('polyglot-', '')} | " + " | ".join(cells) + " |")
    print()
    print("| Agent | Success (95% Wilson) | Cost per run | Model requests per run | Tool calls per run | Wall s per run | Output tokens per run |\n|---|---|---|---|---|---|---|")
    for name, rows in named.items():
        k = sum(r["pass"] for r in rows)
        lo, hi = wilson(k, len(rows))
        n = len(rows)
        print(f"| {name} | {k}/{n} ({100 * k / n:.0f}%, {100 * lo:.0f} to {100 * hi:.0f}) | ${mean([r['cost'] for r in rows]):.4f} | {mean([r['requests'] for r in rows]):.2f} | {mean([r.get('tool_calls', 0) for r in rows]):.2f} | {mean([r['wall'] for r in rows]):.1f} | {mean([r['out'] for r in rows]):,.0f} |")
    print()
    print("Tool results that contain a message (runs with at least one / all results; of the runs that have a transcript):\n")
    print("| Agent | Operation not permitted | not read whole | unable to access |\n|---|---|---|---|")
    for name, rows in named.items():
        have = [r for r in rows if r.get("transcript")]
        cell = lambda key: f"{sum(1 for r in have if r[key])}/{len(have)} runs, {sum(r[key] for r in have)} results"
        print(f"| {name} | {cell('not_permitted')} | {cell('not_read_whole')} | {cell('unable_to_access')} |")
    print()
    print("Use of `recall`, fold-note handles and instruction files (per run; fold-note figures need the observer log):\n")
    print("| Agent | runs that called recall | recall calls | runs whose requests carried a fold note | runs with recall offered | runs that edited AGENTS.md or CLAUDE.md |\n|---|---|---|---|---|---|")
    for name, rows in named.items():
        have = [r for r in rows if r.get("transcript")]
        seen = [r for r in rows if "fold_note_requests" in r]
        fold = f"{sum(1 for r in seen if r['fold_note_requests'])}/{len(seen)}" if seen else "not observed"
        offered = f"{sum(1 for r in seen if r['recall_offered'])}/{len(seen)}" if seen else "not observed"
        print(f"| {name} | {sum(1 for r in have if r['recall_calls'])}/{len(have)} | {sum(r['recall_calls'] for r in have)} | {fold} | {offered} | {sum(1 for r in have if r['instruction_edits'])}/{len(have)} |")
    print()
    print("| Pair (a minus b) | Metric | Mean difference over the exercises (95% interval) |\n|---|---|---|")
    for a, b in pairs:
        if a not in named or b not in named:
            continue
        for key, label in (("pass", "success rate"), ("cost", "cost $"), ("requests", "model requests"), ("tool_calls", "tool calls")):
            m, lo, hi, n = paired(named[a], named[b], key)
            print(f"| {a} - {b} | {label} | {m:+.4f} ({lo:+.4f} to {hi:+.4f}), {'excludes 0' if (lo > 0 or hi < 0) else 'contains 0'} |")
    print()
    for name, rows in named.items():
        print(extras(name, rows))


def arms_block(argv):
    """The new build's settings on the differing exercises, next to the old build's default: per exercise and overall, paired against the baseline of the same pairing."""
    ids = argv[0].split(",")
    # A setting may come from several invocations (comma-separated folders): a task is taken whole from the first one that has all 10 repeats of it.
    load = lambda folders, arm: first_complete([load_neore_segments(folder, arm) for folder in folders.split(",")], repeats=10)
    named = {
        "old build, s3a (10)": load(argv[1], "neore-s3a"),
        "new build, s3a (10)": load(argv[2], "neore-s3a"),
        "new build, s3a+s7 (10)": load(argv[3], "neore-s3a-s7"),
    }
    if argv[4] != "none":
        named["new build, no arms (10)"] = load(argv[4], "neore")
    named = {n: [r for r in rows if r["task"] in ids] for n, rows in named.items()}
    json.dump([{**r, "set": "arms-block", "agent": a} for a, rows in named.items() for r in rows], open(argv[5], "w"), indent=1)
    pairs = [("new build, s3a+s7 (10)", "new build, s3a (10)"), ("new build, s3a (10)", "old build, s3a (10)"), ("new build, s3a (10)", "new build, no arms (10)")]
    arms_report(named, ids, pairs)


def recall_block(argv):
    """Settings given as `label|arm|folders` (comma-separated folders), compared on the same exercises:
    summarize.py recall <ids> <runs.json out> <pairs by position, e.g. 1:0,2:1> <spec>..."""
    ids = argv[0].split(",")
    specs = [spec.split("|") for spec in argv[3:]]
    named = {label: first_complete([load_neore_segments(folder, arm) for folder in folders.split(",")], repeats=10) for label, arm, folders in specs}
    named = {n: [r for r in rows if r["task"] in ids] for n, rows in named.items()}
    json.dump([{**r, "set": "recall-block", "agent": a} for a, rows in named.items() for r in rows], open(argv[1], "w"), indent=1)
    labels = list(named)
    pairs = [(labels[int(a)], labels[int(b)]) for a, b in (pair.split(":") for pair in argv[2].split(","))]
    arms_report(named, ids, pairs)


def fisher_exact(a, n1, b, n2):
    """Two-sided exact p of a passes in n1 runs against b passes in n2 runs (Fisher)."""
    from math import comb

    k, total = a + b, n1 + n2

    def point(x):
        return comb(n1, x) * comb(n2, k - x) / comb(total, k)

    observed = point(a)

    return min(1.0, sum(point(x) for x in range(max(0, k - n2), min(n1, k) + 1) if point(x) <= observed + 1e-12))


def confirm(argv):
    """The s7 confirm run: s3a against s3a+s7 over the exercises both finished in every repeat, per language folders joined (comma-separated)."""
    repeats = int(argv[0])
    load = lambda folders, arm: [r for folder in folders.split(",") for r in load_neore_segments(folder, arm)]
    base = load(argv[1], "neore-s3a")
    feat = load(argv[2], "neore-s3a-s7")

    def done(rows):
        n = defaultdict(int)
        for r in rows:
            n[r["task"]] += 1
        return {t for t, c in n.items() if c >= repeats}

    common = sorted(done(base) & done(feat))
    named = {"s3a": [r for r in base if r["task"] in common], "s3a+s7": [r for r in feat if r["task"] in common]}
    json.dump([{**r, "set": "confirm", "agent": a} for a, rows in named.items() for r in rows], open(argv[3], "w"), indent=1)
    print(f"## {len(common)} exercises, {repeats} repeats each, both settings\n")
    print("| Agent | Success (95% Wilson) | Per repeat | Cost per run | Model requests per run | Tool calls per run | Wall s per run | Output tokens per run |\n|---|---|---|---|---|---|---|---|")
    for name, rows in named.items():
        k = sum(r["pass"] for r in rows)
        lo, hi = wilson(k, len(rows))
        per = defaultdict(list)
        for r in rows:
            per[r["run"]].append(1 if r["pass"] else 0)
        reps = ", ".join(f"{round(100 * mean(v))}%" for _, v in sorted(per.items()))
        print(f"| {name} | {k}/{len(rows)} ({100 * k / len(rows):.1f}%, {100 * lo:.1f} to {100 * hi:.1f}) | {reps} | ${mean([r['cost'] for r in rows]):.4f} | {mean([r['requests'] for r in rows]):.2f} | {mean([r.get('tool_calls', 0) for r in rows]):.2f} | {mean([r['wall'] for r in rows]):.1f} | {mean([r['out'] for r in rows]):,.0f} |")
    print()
    print("| Metric (s3a+s7 minus s3a) | Mean difference over exercises (95% bootstrap interval) |\n|---|---|")
    for key, label in (("pass", "success rate"), ("cost", "cost $"), ("requests", "model requests"), ("tool_calls", "tool calls"), ("wall", "wall s"), ("out", "output tokens")):
        m, lo, hi, n = paired(named["s3a+s7"], named["s3a"], key)
        print(f"| {label} | {m:+.4f} ({lo:+.4f} to {hi:+.4f}), {'excludes 0' if (lo > 0 or hi < 0) else 'contains 0'}; {n} exercises |")
    print()
    pb, pf = by_task(named["s3a"], "pass"), by_task(named["s3a+s7"], "pass")
    threshold = 0.05 / len(common)
    up = [t for t in common if pf[t] > pb[t]]
    down = [t for t in common if pf[t] < pb[t]]
    row = lambda t: (t.replace("polyglot-", ""), round(pb[t] * repeats), round(pf[t] * repeats), fisher_exact(round(pf[t] * repeats), repeats, round(pb[t] * repeats), repeats))
    print(f"Exercises that flip, {len(up)} up and {len(down)} down of {len(common)} (passes out of {repeats}: s3a, s3a+s7; exact two-sided p; Bonferroni threshold for {len(common)} comparisons {threshold:.5f}):\n")
    print("| Exercise | s3a | s3a+s7 | exact p | direction | significant after correction |\n|---|---|---|---|---|---|")
    for t in sorted(up + down, key=lambda t: row(t)[3]):
        name, b, f, p = row(t)
        print(f"| {name} | {b}/{repeats} | {f}/{repeats} | {p:.5f} | {'up' if f > b else 'down'} | {'yes' if p < threshold else 'no'} |")
    print()
    print("Per language:\n\n| Language | exercises | s3a | s3a+s7 |\n|---|---|---|---|")
    for lang in ("go", "py", "rs"):
        ts = [t for t in common if t.startswith(f"polyglot-{lang}-")]
        a = sum(r["pass"] for r in named["s3a"] if r["task"] in ts)
        b = sum(r["pass"] for r in named["s3a+s7"] if r["task"] in ts)
        n = len(ts) * repeats
        print(f"| {lang} | {len(ts)} | {a}/{n} ({100 * a / n:.1f}%) | {b}/{n} ({100 * b / n:.1f}%) |" if n else f"| {lang} | 0 | none | none |")
    print()
    print("Tool results that contain a message (runs with at least one / all results):\n\n| Setting | Operation not permitted | not read whole | unable to access |\n|---|---|---|---|")
    for name, rows in named.items():
        have = [r for r in rows if r.get("transcript")]
        cell = lambda key: f"{sum(1 for r in have if r[key])}/{len(have)} runs, {sum(r[key] for r in have)} results"
        print(f"| {name} | {cell('not_permitted')} | {cell('not_read_whole')} | {cell('unable_to_access')} |")
    print()
    for name, rows in named.items():
        print(extras(name, rows))


def effort(argv):
    """Neore with a reasoning effort against Neore without one, opencode and Claude Code, on the exercises all of them finished in both repeats."""
    none = first_complete([load_neore_segments(folder, "neore-s3a") for folder in argv[0].split(",")])
    claude = load_third(argv[1], "claude-code")[0]
    opencode = latest_runs([load_third(folder, "opencode")[0] for folder in argv[2].split(",")])
    named = {"neore-s3a (default effort)": none}
    for arm, folders in (("neore-s3a-medium", argv[3]), ("neore-s3a-high", argv[4])):
        if folders != "none":
            named[arm] = first_complete([load_neore_segments(folder, arm) for folder in folders.split(",")])
    named["opencode"] = opencode
    named["claude-code"] = claude

    def done(rows, repeats=2):
        n = defaultdict(int)
        for r in rows:
            n[r["task"]] += 1
        return {t for t, c in n.items() if c >= repeats}

    common = set.intersection(*(done(rows) for rows in named.values()))
    pg = {n: [r for r in rows if r["task"] in common] for n, rows in named.items()}
    json.dump([{**r, "set": "polyglot-effort", "agent": a} for a, rows in pg.items() for r in rows], open(argv[5], "w"), indent=1)
    efforts = [n for n in pg if n.startswith("neore-s3a-")]
    print(f"## Polyglot, the {len(common)} exercises every row finished in both repeats\n")
    print(HEAD)
    for name, rows in pg.items():
        print(line(name, rows))
    print()
    print(by_language(pg))
    print()
    print(pair_table(pg, focus=set(efforts)))
    print()
    print("Exercises that flip:\n")
    for e in efforts:
        for other in ["neore-s3a (default effort)", "opencode", "claude-code"] + [x for x in efforts if x != e and x < e]:
            print(flips(pg, e, other))
    print()
    for name, rows in pg.items():
        print(extras(name, rows))


def latest_runs(sets):
    """Rows of several invocations of one agent: a run (task and repeat number) comes from the latest invocation that has it."""
    taken = {}
    for rows in sets:
        for r in rows:
            taken[(r["task"], r["run"])] = r
    return [taken[key] for key in sorted(taken)]


def third(argv):
    """The three-agent polyglot table, over the exercises every agent finished. An agent's rows come from several invocations: a task is taken from the first one
    that ran every repeat of it (Neore); an invocation that was stopped and rerun for some tasks gives each run from the latest invocation that has it (opencode)."""
    neore = first_complete([load_neore_segments(folder, "neore-s3a") for folder in argv[0].split(",")])
    claude = load_third(argv[1], "claude-code")[0]
    opencode = latest_runs([load_third(folder, "opencode")[0] for folder in argv[2].split(",")])

    def done(rows, repeats=2):
        n = defaultdict(int)
        for r in rows:
            n[r["task"]] += 1
        return {t for t, c in n.items() if c >= repeats}

    common = done(neore) & done(claude) & done(opencode)
    named = {"neore-s3a": neore, "claude-code": claude, "opencode": opencode}
    pg = {n: [r for r in rows if r["task"] in common] for n, rows in named.items()}
    json.dump([{**r, "set": "polyglot-common", "agent": a} for a, rows in pg.items() for r in rows] + [{**r, "set": "polyglot-all-finished", "agent": a} for a, rows in named.items() for r in rows], open(argv[3], "w"), indent=1)
    print(f"## Polyglot, the {len(common)} exercises all three agents finished in both repeats\n")
    print(HEAD)
    for name, rows in pg.items():
        print(line(name, rows))
    print()
    print("Each agent over every exercise it finished:\n")
    print(HEAD)
    for name, rows in named.items():
        print(line(f"{name} ({len(done(rows))} exercises)", rows))
    print()
    print(by_language(pg))
    print()
    print(pair_table(pg))
    print()
    print(disagreements(pg))
    print()
    for name, rows in pg.items():
        print(extras(name, rows))
    print()
    print("Runs by end reason:", {n: dict(sorted(__import__("collections").Counter(r["ended"] for r in rows).items())) for n, rows in named.items()})


# The plan's per-run cost estimate by track at the first-party rate, and the measured multiplier of each agent.
# What a run of a track costs the first-party agent. The first tasks of A and C were measured at $0.10 to $0.24 a run (7 to 10 requests); the harder set (several files, a requirement in a docs file, a cause away from
# the failing test) is ESTIMATED, not measured, at 20 to 30 requests with a context that grows to 50,000 to 80,000 tokens: $0.50 for a fix of A and $0.40 for a fixture of C (a range of $0.30 to $0.80 is expected, and
# G5 refuses a measured mean above 1.5 times the estimate). A 32-prompt long session was measured at $1.70 to $1.88 for the three agents; one of 37 to 40 prompts with five long reads is estimated at $3.1 (the reads and
# a compaction roughly double the 32-prompt figure's cache reads and fresh input). The multipliers are the measured ratios.
TRACK_ESTIMATE_USD = {"a": 0.50, "b": 3.10, "c": 0.40}
AGENT_MULTIPLIER = {"neore": 1.0, "claude": 1.3, "opencode": 1.1}
# A long-session run is valid for the compaction question when the agent had read enough before its first edit (the first-party agent edited at 0.16 of the window after the exploration prompt, the
# other two later) and the whole session wrote at least 1.3 windows of fresh input, so that a window of 200,000 tokens cannot hold it unfolded.
FIRST_EDIT_SHARE = 0.15
WHOLE_SESSION_SHARE = 1.3
NOTICE = re.compile(r"Folded \d+|compact(?:ed|ion)", re.IGNORECASE)
EDIT_KINDS = {"edit", "delete", "move"}
DROP = 0.7
DROP_WINDOW = 0.05


def agent_kind(agent):
    return next(kind for kind in AGENT_MULTIPLIER if agent.startswith(kind))


def pilot_lines(folder, records):
    """The proxy lines of each record of one invocation folder, in the order of the records. A run is found by the working copy's name in its tag (the third-party agents, and
    the first-party agent when its runs are tagged); an untagged log is cut at each model-list request, as `load_neore_segments` does."""
    tags, lines, segments = defaultdict(list), defaultdict(list), []
    for text in pathlib.Path(f"{folder}/proxy.jsonl").read_text().splitlines():
        line = json.loads(text)
        tag = line.get("tag", "")
        if "__" in tag:
            if tag not in lines:
                tags[tag.split("__", 1)[1].rsplit("-", 1)[0]].append(tag)
            lines[tag].append(line)
        elif not line.get("model") and line.get("status") == 200 and not line.get("partial"):
            segments.append([])
        elif segments:
            segments[-1].append(line)
    out = []
    for position, r in enumerate(records):
        mine = tags.get("neore-eval-" + r["taskId"][:24], [])
        if mine:
            out.append(lines[mine[r["run"] - 1]] if len(mine) >= r["run"] else [])
        else:
            out.append(segments[position] if position < len(segments) else [])
    return out


# A shell command that writes a file of the repository: an in-place sed, a Python write, a redirect or tee to somewhere other than the scratch folder, or a patch. The agents write most files this way.
WRITES = re.compile(r"\bsed\s+-i|write_text\(|\bopen\([^)]*['\"][wa]|(?<![0-9&>])>>?\s*(?!&|\$TMPDIR|\$\{TMPDIR|/tmp|/dev/null)[^\s&]|\btee\b(?!\s+\$TMPDIR|\s+/tmp)|apply_patch|git\s+apply|\bpatch\b")


def is_edit(update):
    """Whether a tool call changes a file: an edit-like kind, or a shell command that writes one (approximate: the command's text is read, not run)."""
    if update.get("kind") in EDIT_KINDS:
        return True
    command = (update.get("rawInput") or {}).get("command", "") if isinstance(update.get("rawInput"), dict) else ""
    return isinstance(command, str) and WRITES.search(command) is not None


def transcript_facts(folder, arm, record):
    """From a run's transcript: the number of model requests (`usage_update`s) before the first file edit or None when it never edited, and the notices of a fold or compaction the agent made
    (counted over its own messages, never over tool results, which quote files)."""
    requests, before_edit, notices, recalls = 0, None, 0, 0
    try:
        text = pathlib.Path(f"{folder}/transcripts/{arm}__{record['taskId']}__{record['run']}.jsonl").read_text()
    except OSError:
        return None, 0, 0, False
    for entry in text.splitlines():
        try:
            update = json.loads(entry).get("params", {}).get("update", {})
        except ValueError:
            continue
        kind = update.get("sessionUpdate")
        if kind == "usage_update":
            requests += 1
        elif kind == "tool_call":
            recalls += str(update.get("title", "")).startswith("recall ")
            if before_edit is None and is_edit(update):
                before_edit = requests
        elif kind in ("agent_message_chunk", "agent_thought_chunk"):
            body = (update.get("content") or {}).get("text", "") if isinstance(update.get("content"), dict) else ""
            notices += len(NOTICE.findall(body))
    return before_edit, notices, recalls, True


def pilot_row(folder, agent, record, mine, window):
    """One run of the pilot: outcome, cost from the proxy, the window figures, folds and compactions, and, for a long session, whether the run is valid for the compaction question."""
    answered = [x for x in mine if x.get("model") and x.get("status", 200) == 200]
    models = defaultdict(int)
    for x in answered:
        models[x["model"]] += 1
    main = [x for x in answered if models and x["model"] == max(models, key=models.get)]
    side = [x.get("inputSide", x.get("in", 0) + x.get("cr", 0) + x.get("cw", 0)) for x in main]
    fresh = [x.get("in", 0) + x.get("cw", 0) for x in main]
    before_edit, notices, recalls, has_transcript = transcript_facts(folder, record["arm"], record)
    # A fold replaces old tool results by short notes (a batch gives back at least 5 percent of the room, so of the window), a compaction replaces the oldest messages by a summary (a fall of
    # 30 percent or more of the request before it): either shows as the input of a request being lower than the one before it by that much.
    steps = list(zip(side, side[1:]))
    drops = sum(1 for earlier, later in steps if earlier - later >= DROP_WINDOW * (window or 200_000))
    compactions = sum(1 for earlier, later in steps if later < DROP * earlier)
    fresh_before_edit = sum(fresh) if before_edit is None else sum(fresh[:before_edit])
    return {
        "agent": agent, "task": record["taskId"], "track": record["taskId"][0], "run": record["run"], "success": bool(record["success"]), "cost": sum(price(x) for x in mine),
        "requests": len(answered), "peak": max(side, default=0), "fresh": sum(fresh), "fresh_before_edit": fresh_before_edit, "over_window": sum(1 for x in main if x.get("overWindow")),
        "folds": notices, "drops": drops, "compactions": compactions, "recalls": recalls, "transcript": has_transcript, "timed_out": bool(record.get("timedOut")), "check_error": bool(record.get("checkError")),
        "no_cost": not any(price(x) > 0 for x in mine),
        "valid_for_compaction": None if record["taskId"][0] != "b" or not window else fresh_before_edit >= FIRST_EDIT_SHARE * window and sum(fresh) >= WHOLE_SESSION_SHARE * window,
    }


def load_pilot(pilot, window):
    """Every run of every invocation folder (`<pilot>/<stage>/<agent>/`), as rows."""
    rows = []
    for harness_file in sorted(glob.glob(f"{pilot}/*/*/results/baseline-live-*.json")):
        folder = harness_file.rsplit("/results/", 1)[0]
        agent = folder.rsplit("/", 1)[1]
        records = json.loads(pathlib.Path(harness_file).read_text())["records"]
        for record, mine in zip(records, pilot_lines(folder, records)):
            rows.append(pilot_row(folder, agent, record, mine, window))
    return rows


def gates(rows):
    """G2 to G6 of the plan's pilot decision rule, each as (name, passed, the numbers). G1 is checked offline, before any run."""
    out = [("G1 validity", None, "checked offline: `build.mjs --verify 5` for A and B, `eval:acp:verify` for C; not computed from the pilot's runs")]
    agents = sorted({r["agent"] for r in rows})
    ac = [r for r in rows if r["track"] in "ac"]
    success = {a: mean([float(r["success"]) for r in ac if r["agent"] == a]) for a in agents if any(r["agent"] == a for r in ac)}
    if success:
        best, worst = max(success.values()), min(success.values())
        counts = {a: sum(1 for r in ac if r["agent"] == a) for a in success}
        thin = " ; a sample this small is weak: one run moves a rate by " + f"{100 / max(min(counts.values()), 1):.0f}" + " points" if min(counts.values()) < 5 else ""
        out.append(("G2 headroom", best <= 0.85 and worst >= 0.15,
                    f"best {best:.0%}, worst {worst:.0%} on A and C ({', '.join(f'{a} {v:.0%} of {counts[a]} runs' for a, v in success.items())}){thin}"))
    else:
        out.append(("G2 headroom", False, "no run of track A or C"))
    outcomes = defaultdict(set)
    for r in rows:
        outcomes[r["task"]].add(r["success"])
    unequal = sum(1 for values in outcomes.values() if len(values) > 1)
    share = unequal / len(outcomes) if outcomes else 0.0
    out.append(("G3 spread", share >= 0.25, f"{unequal} of {len(outcomes)} tasks have unequal outcomes ({share:.0%})"))
    b = [r for r in rows if r["track"] == "b"]
    valid = [r for r in b if r["valid_for_compaction"]]
    first_party = [r for r in b if agent_kind(r["agent"]) == "neore"]
    folded = any(r["folds"] > 0 or r["drops"] > 0 for r in first_party)
    exceeded = [r for r in first_party if r["over_window"] > 0]
    out.append(("G4 long session", bool(b) and len(valid) >= 0.8 * len(b) and folded and not exceeded,
                f"{len(valid)} of {len(b)} runs valid; first-party fold or compaction seen: {folded}; first-party runs over the window: {len(exceeded)}"))
    worst_ratio, ratios = 0.0, []
    for track in sorted({r["track"] for r in rows}):
        for a in agents:
            mine = [r["cost"] for r in rows if r["track"] == track and r["agent"] == a]
            if mine:
                estimate = TRACK_ESTIMATE_USD[track] * AGENT_MULTIPLIER[agent_kind(a)]
                worst_ratio = max(worst_ratio, mean(mine) / estimate)
                ratios.append(f"{track}/{a} ${mean(mine):.2f} vs ${estimate:.2f}")
    out.append(("G5 cost", worst_ratio <= 1.5, f"worst measured/estimate {worst_ratio:.2f} ({'; '.join(ratios)})"))
    bad = [r for r in rows if r["timed_out"] or r["check_error"] or r["no_cost"]]
    out.append(("G6 infrastructure", bool(rows) and len(bad) <= 0.05 * len(rows),
                f"{len(bad)} of {len(rows)} runs timed out, had a check error or no cost ({len(rows)} runs: one run is {100 / max(len(rows), 1):.0f} percent; the bound is 5 percent)"))
    return out


def pilot(argv):
    pilot_folder = argv[0]
    window = int(argv[2]) if len(argv) > 2 else json.load(open(f"{__file__.rsplit('/', 1)[0]}/pilot.json"))["window"]
    rows = load_pilot(pilot_folder, window)
    if len(argv) > 1 and argv[1] != "-":
        json.dump(rows, open(argv[1], "w"), indent=1)
    print(f"pilot: {len(rows)} runs, window {window}\n")
    print("| track | agent | runs | success | cost/run | requests | peak | fold notices | context drops | compactions | recalls | over window | invalid for compaction |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for track in sorted({r["track"] for r in rows}):
        for a in sorted({r["agent"] for r in rows}):
            mine = [r for r in rows if r["track"] == track and r["agent"] == a]
            if not mine:
                continue
            invalid = sum(1 for r in mine if r["valid_for_compaction"] is False) if track == "b" else "-"
            print(f"| {track} | {a} | {len(mine)} | {sum(r['success'] for r in mine)}/{len(mine)} | ${mean([r['cost'] for r in mine]):.2f} | {mean([r['requests'] for r in mine]):.0f} | "
                  f"{max(r['peak'] for r in mine)} | {sum(r['folds'] for r in mine)} | {sum(r['drops'] for r in mine)} | {sum(r['compactions'] for r in mine)} | {sum(r['recalls'] for r in mine)} | {sum(r['over_window'] for r in mine)} | {invalid} |")
    longs = [r for r in rows if r["track"] == "b"]
    if longs:
        print("\nTrack B, per run: what happened to the context (a context drop is a request whose input is 5 percent of the window or more below the one before: a fold or a compaction; a compaction is a fall of 30 percent or more)\n")
        print("| agent | task | run | success | requests | peak | fold notices | context drops | compactions | recalls | fresh input | before first edit | valid |")
        print("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
        for r in longs:
            print(f"| {r['agent']} | {r['task']} | {r['run']} | {r['success']} | {r['requests']} | {r['peak']} | {r['folds']} | {r['drops']} | {r['compactions']} | {r['recalls']} | {r['fresh']} | {r['fresh_before_edit']} | {r['valid_for_compaction']} |")
    print("\n| gate | result | numbers |\n|---|---|---|")
    for name, passed, numbers in gates(rows):
        print(f"| {name} | {'not computed' if passed is None else 'pass' if passed else 'FAIL'} | {numbers} |")


def main():
    if sys.argv[1] == "recall":
        return recall_block(sys.argv[2:])
    if sys.argv[1] == "pilot":
        return pilot(sys.argv[2:])
    if sys.argv[1] == "confirm":
        return confirm(sys.argv[2:])
    if sys.argv[1] == "arms":
        return arms_block(sys.argv[2:])
    if sys.argv[1] == "targeted":
        return targeted(sys.argv[2:])
    if sys.argv[1] == "effort":
        return effort(sys.argv[2:])
    if sys.argv[1] == "third":
        return third(sys.argv[2:])
    if sys.argv[1] == "second":
        return second(sys.argv[2:])
    mode = sys.argv[1]
    if mode == "tasks":
        claude, _ = load_third(sys.argv[2], "claude-code")
        opencode, _ = load_third(sys.argv[3], "opencode")
        neore = load_neore_pilot(sys.argv[4])
    else:
        claude, _ = load_third(sys.argv[2], "claude-code")
        opencode, _ = load_third(sys.argv[3], "opencode")
        neore = load_neore_segments(sys.argv[4])
    named = {"neore": neore, "claude-code": claude, "opencode": opencode}
    if len(sys.argv) > 5:
        json.dump([{**r, "agent": a} for a, rows in named.items() for r in rows], open(sys.argv[5], "w"), indent=1)
    print(HEAD)
    for name, rows in named.items():
        print(line(name, rows))
    print()
    print(pair_table(named))
    print()
    for name, rows in named.items():
        print(extras(name, rows))


if __name__ == "__main__":
    main()

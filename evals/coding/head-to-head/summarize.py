#!/usr/bin/env python3
"""Tables for the head-to-head comparison, from the harness files, the proxy logs and the pilot's run table of Neore's own agent.

  python3 -I summarize.py tasks   <claude-dir> <opencode-dir> <pilot-full-2/runs.json> [runs.json out]
  python3 -I summarize.py polyglot <claude-dir> <opencode-dir> <neore-dir> [runs.json out]

A run folder is the `H2H_OUT` of one `run.sh`. Third-party runs are joined to their proxy lines by the working copy's name (task id plus a random
suffix) in the order the runs started. Intervals are 95% bootstrap intervals that resample TASKS (the unit that varies), seed 1, 4000 resamples.
"""
import glob
import json
import math
import random
import sys
from collections import defaultdict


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
        sonnet = [x for x in mine if x.get("priced") == "list"]
        other = [x for x in mine if x.get("priced") == "assumed" and x.get("status") == 200]
        add = lambda xs, k: sum(x.get(k, 0) for x in xs)
        rows.append({
            "task": r["taskId"], "run": r["run"], "success": bool(r["success"]), "wall": r["wallMs"] / 1000, "turns": r["turns"],
            "in": add(mine, "in") + add(mine, "cr") + add(mine, "cw"), "uncached": add(mine, "in"), "out": add(mine, "out"), "cr": add(mine, "cr"), "cw": add(mine, "cw"),
            "cost": add(mine, "costUsd"), "cost_sonnet": add(sonnet, "costUsd"), "cost_other": add(other, "costUsd"), "tokens_other": add(other, "in") + add(other, "cr") + add(other, "cw") + add(other, "out"),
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


def load_neore_polyglot(folder):
    """Neore's agent carries no per-run tag; each of its runs starts with one model-list request (no model in the answer), which cuts the log into runs.
    The cut is trusted only when the runs' costs equal the harness's, record by record."""
    harness = json.load(open(sorted(glob.glob(f"{folder}/results/baseline-live-*.json"))[-1]))
    records = [r for r in harness["records"] if r["arm"] == "neore"]
    segments = []
    for text in open(f"{folder}/proxy.jsonl"):
        line = json.loads(text)
        if not line.get("model") and line.get("status") == 200:
            segments.append([])
        elif segments:
            segments[-1].append(line)
    assert len(segments) == len(records), "the proxy log does not cut into one segment per run"
    rows = []
    for r, seg in zip(records, segments):
        add = lambda k: sum(x.get(k, 0) for x in seg)
        assert abs(add("costUsd") - r["costUsd"]) < 2e-6, f"segment cost differs from the harness cost for {r['taskId']} #{r['run']}"
        rows.append({
            "task": r["taskId"], "run": r["run"], "success": bool(r["success"]), "wall": r["wallMs"] / 1000, "turns": r["turns"], "cost": add("costUsd"), "harness_cost": r["costUsd"],
            "in": add("in") + add("cr") + add("cw"), "uncached": add("in"), "out": add("out"), "cr": add("cr"), "cw": add("cw"), "requests": sum(1 for x in seg if x.get("model")),
            "ended": "timeout" if r.get("timedOut") else ("error" if r.get("error") else "answered"), "pass": r.get("benchmarkPass", r["success"]),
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


def pair_table(named):
    names = list(named)
    out = ["| Pair (a minus b) | Metric | Mean difference over tasks (95% interval) | Tasks | Run-to-run sd of a / b |", "|---|---|---|---|---|"]
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            a, b = names[i], names[j]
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
        f"cost of other-model requests (priced as the main model): ${other:.4f} in {sum(r.get('tokens_other', 0) for r in rows):,} tokens; agent-reported cost sum: "
        f"${sum(r['harness_cost'] for r in rows if r.get('harness_cost') is not None):.2f} against proxy ${sum(r['cost'] for r in rows):.2f}"
    )


def main():
    mode = sys.argv[1]
    if mode == "tasks":
        claude, _ = load_third(sys.argv[2], "claude-code")
        opencode, _ = load_third(sys.argv[3], "opencode")
        neore = load_neore_pilot(sys.argv[4])
    else:
        claude, _ = load_third(sys.argv[2], "claude-code")
        opencode, _ = load_third(sys.argv[3], "opencode")
        neore = load_neore_polyglot(sys.argv[4])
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

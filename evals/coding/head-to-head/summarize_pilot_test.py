"""Tests of the pilot tables of summarize.py, on a pilot folder the test writes: no proxy, no model, no key.

    python3 -I evals/coding/head-to-head/summarize_pilot_test.py
"""

import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest

# Loading summarize.py must leave no compiled file in the repository.
sys.dont_write_bytecode = True

HERE = pathlib.Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("summarize", HERE / "summarize.py")
summarize = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(summarize)

WINDOW = 1000


def request(tag, side, fresh, overWindow=False):
    line = {"tag": tag, "model": "claude-sonnet-5-6", "status": 200, "in": fresh, "cr": side - fresh, "cw": 0, "out": 0, "inputSide": side}
    return {**line, "overWindow": True} if overWindow else line


def write_invocation(root, stage, agent, records, lines, transcripts=None):
    folder = root / stage / agent
    (folder / "results").mkdir(parents=True)
    (folder / "transcripts").mkdir()
    (folder / "results" / "baseline-live-1.json").write_text(json.dumps({"records": records}))
    (folder / "proxy.jsonl").write_text("".join(json.dumps(line) + "\n" for line in lines))
    for name, updates in (transcripts or {}).items():
        (folder / "transcripts" / f"{name}.jsonl").write_text("".join(json.dumps({"params": {"update": update}}) + "\n" for update in updates))


def record(arm, task, run, success=True, **extra):
    return {"arm": arm, "taskId": task, "run": run, "success": success, "wallMs": 1000, "turns": 3, **extra}


class PilotTables(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_a_long_session_is_valid_only_with_enough_fresh_input_before_the_first_edit_and_overall(self):
        task = "b-py-long"
        tag = f"claude__neore-eval-{task}-AbC123"
        # Four requests of 400 fresh tokens each: 1600 in all (1.6 W), 800 before the edit that follows the second request (0.8 W).
        lines = [request(tag, 500 + 100 * n, 400) for n in range(4)]
        updates = [{"sessionUpdate": "usage_update"}, {"sessionUpdate": "usage_update"}, {"sessionUpdate": "tool_call", "kind": "edit"}, {"sessionUpdate": "usage_update"}]
        write_invocation(self.root, "stage1", "claude-code-closed-w200k", [record("claude-code-closed-w200k", task, 1)], lines, {f"claude-code-closed-w200k__{task}__1": updates})

        [row] = summarize.load_pilot(str(self.root), WINDOW)

        self.assertEqual((row["track"], row["requests"], row["fresh"], row["fresh_before_edit"], row["peak"]), ("b", 4, 1600, 800, 800))
        self.assertTrue(row["valid_for_compaction"])
        # 1600 fresh tokens at 2 dollars and 1000 cached tokens at 0.10 per million.
        self.assertAlmostEqual(row["cost"], (1600 * 2 + 1000 * 0.10) / 1e6, places=9)
        self.assertEqual(summarize.load_pilot(str(self.root), 2000)[0]["valid_for_compaction"], False)

    def test_a_drop_of_the_context_and_a_notice_of_the_agent_count_as_compactions_but_a_tool_result_does_not(self):
        task = "b-py-long"
        tag = f"neore__neore-eval-{task}-Zz9"
        lines = [request(tag, 900, 300), request(tag, 950, 50), request(tag, 400, 300, overWindow=True)]
        updates = [
            {"sessionUpdate": "agent_message_chunk", "content": {"text": "Folded 12 older tool results"}},
            {"sessionUpdate": "tool_call_update", "content": [{"content": {"text": "the file says compaction"}}]},
        ]
        write_invocation(self.root, "stage1", "neore-s3a", [record("neore-s3a", task, 1)], lines, {f"neore-s3a__{task}__1": updates})

        [row] = summarize.load_pilot(str(self.root), WINDOW)

        self.assertEqual((row["folds"], row["drops"], row["compactions"], row["over_window"]), (1, 1, 1, 1))

    def test_a_fold_is_a_smaller_drop_than_a_compaction_and_a_recall_call_is_counted(self):
        task = "b-py-long"
        tag = f"neore__neore-eval-{task}-Fo1"
        lines = [request(tag, 600, 300), request(tag, 540, 20), request(tag, 700, 200)]
        updates = [{"sessionUpdate": "tool_call", "kind": "read", "title": "recall T3"}, {"sessionUpdate": "tool_call", "kind": "read", "title": "read_file x"}]
        write_invocation(self.root, "stage1", "neore-s3a", [record("neore-s3a", task, 1)], lines, {f"neore-s3a__{task}__1": updates})

        [row] = summarize.load_pilot(str(self.root), WINDOW)

        self.assertEqual((row["drops"], row["compactions"], row["recalls"]), (1, 0, 1))

    def test_the_first_edit_is_found_in_a_shell_command_that_writes_a_file(self):
        task = "b-py-long"
        tag = f"claude__neore-eval-{task}-Ed1"
        lines = [request(tag, 500, 400), request(tag, 700, 300), request(tag, 900, 300)]
        updates = [
            {"sessionUpdate": "usage_update"},
            {"sessionUpdate": "tool_call", "kind": "execute", "rawInput": {"command": "cat > $TMPDIR/n.py <<'EOF'\nprint(1)\nEOF\npython3 $TMPDIR/n.py 2>&1"}},
            {"sessionUpdate": "usage_update"},
            {"sessionUpdate": "tool_call", "kind": "execute", "rawInput": {"command": "sed -i 's/a/b/' src/click/types.py"}},
            {"sessionUpdate": "usage_update"},
        ]
        write_invocation(self.root, "stage1", "claude-code-closed-w200k", [record("claude-code-closed-w200k", task, 1)], lines, {f"claude-code-closed-w200k__{task}__1": updates})

        [row] = summarize.load_pilot(str(self.root), WINDOW)

        self.assertEqual(row["fresh_before_edit"], 700, "the scratch script and its run are no edit; the sed after the second request is")

    def test_an_untagged_log_is_cut_at_each_model_list_request(self):
        task = "c-go-01"
        listing = {"status": 200, "model": ""}
        lines = [listing, {**request("x", 100, 100), "tag": ""}, listing, {**request("x", 200, 200), "tag": ""}]
        records = [record("neore-s3a", task, 1), record("neore-s3a", task, 2, success=False)]
        write_invocation(self.root, "stage1", "neore-s3a", records, lines)

        rows = summarize.load_pilot(str(self.root), WINDOW)

        self.assertEqual([(row["run"], row["fresh"]) for row in rows], [(1, 100), (2, 200)])

    def test_the_gates_read_headroom_spread_long_sessions_cost_and_infrastructure(self):
        rows = []
        for agent, wins in (("neore-s3a", (True, True)), ("claude-code-closed-w200k", (True, False)), ("opencode-closed-w200k", (False, False))):
            for index, won in enumerate(wins):
                rows.append({"agent": agent, "task": f"a-task-{index}", "track": "a", "run": 1, "success": won, "cost": summarize.TRACK_ESTIMATE_USD["a"] * summarize.AGENT_MULTIPLIER[summarize.agent_kind(agent)],
                             "folds": 0, "drops": 0, "over_window": 0, "valid_for_compaction": None, "timed_out": False, "check_error": False, "no_cost": False})
        found = {name: (passed, numbers) for name, passed, numbers in summarize.gates(rows)}

        self.assertIsNone(found["G1 validity"][0])
        self.assertFalse(found["G2 headroom"][0], "the best agent won both tasks: above 85 percent")
        self.assertIn("of 2 runs", found["G2 headroom"][1])
        self.assertIn("a sample this small is weak", found["G2 headroom"][1])
        self.assertIn("one run is 17 percent", found["G6 infrastructure"][1])
        self.assertTrue(found["G3 spread"][0])
        self.assertFalse(found["G4 long session"][0], "no run of track B")
        self.assertTrue(found["G5 cost"][0])
        self.assertTrue(found["G6 infrastructure"][0])

        rows[0] = {**rows[0], "timed_out": True}
        self.assertFalse({name: passed for name, passed, _ in summarize.gates(rows)}["G6 infrastructure"])


if __name__ == "__main__":
    unittest.main()

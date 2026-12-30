//! Pi: one test per rule. The lines have the form Pi's own source gives them, every id and number is made up.

use serde_json::json;

use super::*;

const PARENT: &str = "2026-03-02T11-00-00-000Z_parent-1";

/// The header of a session made at `time`, from the session of another file if `parent` is one.
fn session(id: &str, time: &str, parent: Option<&str>) -> Value {
    let header =
        json!({ "type": "session", "version": 3, "id": id, "timestamp": time, "cwd": "/work" });

    match parent {
        Some(name) => with(
            header,
            json!({ "parentSession": format!("/elsewhere/{name}.jsonl") }),
        ),
        None => header,
    }
}

fn started(id: &str) -> Value {
    session(id, "2026-03-02T11:00:00.000Z", None)
}

fn usage(input: u64, output: u64) -> Value {
    json!({ "input": input, "output": output, "cacheRead": 0, "cacheWrite": 0, "totalTokens": input + output,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 } })
}

/// An entry at noon of the first day.
fn entry(kind: &str, id: &str, more: Value) -> Value {
    with(
        json!({ "type": kind, "id": id, "parentId": null, "timestamp": "2026-03-02T12:00:00.000Z" }),
        more,
    )
}

/// An answer of 10 tokens in and `output` out.
fn answer(id: &str, output: u64) -> Value {
    entry(
        "message",
        id,
        json!({ "message": { "role": "assistant", "provider": "anthropic", "model": "claude-a", "content": [], "usage": usage(10, output) } }),
    )
}

fn tool(id: &str, name: &str, output: u64) -> Value {
    entry(
        "message",
        id,
        json!({ "message": { "role": "toolResult", "toolName": name, "content": [], "usage": usage(10, output) } }),
    )
}

/// `(model, answers, output)` of every row.
fn found(logs: &Logs) -> Vec<(String, u64, u64)> {
    logs.rows()
        .into_iter()
        .map(|row| {
            assert_eq!(row.agent, Agent::Pi);

            (row.model, row.answers, row.tokens.output)
        })
        .collect()
}

fn row(model: &str, answers: u64, output: u64) -> (String, u64, u64) {
    (model.to_owned(), answers, output)
}

#[test]
fn rule_16_every_entry_with_usage_counts_and_one_that_names_no_model_is_unknown() {
    let logs = Logs::new("rule16");

    logs.file(
        "pi/--work--/a_s1.jsonl",
        &[
            started("s1"),
            entry("message", "e0", json!({ "message": { "role": "user", "content": "\"usage\"", "usage": "none" } })),
            answer("e1", 1),
            entry("usage", "e2", json!({ "kind": "cache_warm", "provider": "anthropic", "model": "claude-a", "usage": usage(10, 2) })),
            tool("e3", "classify", 4),
            entry("compaction", "e4", json!({ "summary": "text", "usage": usage(10, 8) })),
            entry("branch_summary", "e5", json!({ "summary": "text", "usage": usage(10, 16) })),
            // An answer that failed, an extension's own data, and entries without usage.
            with(answer("e6", 0), json!({ "message": { "usage": usage(0, 0) } })),
            entry("custom", "e7", json!({ "data": { "usage": 9 }, "usage": 9 })),
            entry("compaction", "e8", json!({ "summary": "\"usage\"" })),
        ],
    );

    assert_eq!(found(&logs), [row("claude-a", 2, 3), row("unknown", 3, 28)]);
}

#[test]
fn rule_17_a_forks_copied_entries_count_once_and_its_own_do_too() {
    let mut logs = Logs::new("rule17");
    let own = at(answer("e3", 4), "2026-03-02T14:00:00.000Z");
    let fork = [
        session("fork-1", "2026-03-02T13:00:00.000Z", Some(PARENT)),
        answer("e1", 1),
        own,
    ];
    let parent = format!("pi/--work--/{PARENT}.jsonl");

    logs.neore.insert("parent-1".into());
    logs.file("pi/--other--/a_fork-1.jsonl", &fork);

    // The parent's log is gone: what was copied was used all the same, and in Neore as the name of the file says.
    let origins = |logs: &Logs| -> Vec<_> {
        logs.rows()
            .into_iter()
            .map(|row| (row.origin, row.answers, row.tokens.output, row.check))
            .collect()
    };
    let without = origins(&logs);

    logs.file(&parent, &[started("parent-1"), answer("e1", 1)]);

    let both = origins(&logs);

    assert_eq!(
        both.iter()
            .map(|(origin, answers, output, _)| (*origin, *answers, *output))
            .collect::<Vec<_>>(),
        [(Origin::Neore, 1, 1), (Origin::Outside, 1, 4)]
    );
    // The same code on a computer that lost the parent.
    assert_eq!(without, both);

    // The parent went on after the fork was made: with another id, time, model or count it is no copy.
    logs.file(
        &parent,
        &[
            started("parent-1"),
            answer("e1", 1),
            answer("e2", 1),
            at(answer("e1", 1), "2026-03-02T12:00:00.001Z"),
            answer("e1", 2),
            with(
                answer("e1", 1),
                json!({ "message": { "model": "claude-b" } }),
            ),
        ],
    );
    assert_eq!(
        found(&logs),
        [
            row("claude-a", 4, 5),
            row("claude-a", 1, 4),
            row("claude-b", 1, 1)
        ]
    );
}

#[test]
fn rule_18_a_file_that_is_there_twice_counts_once_and_two_entries_of_one_millisecond_are_two() {
    let logs = Logs::new("rule18");
    let lines = [started("s1"), answer("e1", 1), answer("e2", 1)];

    logs.file("pi/--work--/a_s1.jsonl", &lines);
    logs.file("pi/backup/a_s1.jsonl", &lines[..2]);

    assert_eq!(found(&logs), [row("claude-a", 2, 2)]);
}

#[test]
fn rule_19_a_sub_agents_session_counts_and_its_debug_copy_and_its_parents_report_do_not() {
    let mut logs = Logs::new("rule19");
    let report = |id, output| {
        entry(
            "usage",
            id,
            json!({ "kind": "subagent", "provider": "anthropic", "model": "claude-a", "usage": usage(10, output) }),
        )
    };
    let parent = [
        started("parent-1"),
        answer("e1", 1),
        report("e2", 2),
        tool("e3", "subagent", 4),
    ];

    logs.neore.insert("parent-1".into());
    logs.file(&format!("pi/--work--/{PARENT}.jsonl"), &parent);
    logs.file(
        "pi/--work--/subagent-artifacts/run_agent.jsonl",
        &[started("child-1"), answer("c1", 64)],
    );

    // The sub-agent kept no session here, so what its parent says of it is all there is.
    assert_eq!(found(&logs), [row("claude-a", 2, 3), row("unknown", 1, 4)]);

    logs.file(
        &format!("pi/--work--/{PARENT}/run-id/run-0/session.jsonl"),
        &[started("child-1"), answer("c1", 6)],
    );
    // A fork holds a copy of the report and has no sub-agent of its own.
    logs.file(
        "pi/--work--/a_fork-1.jsonl",
        &[
            session("fork-1", "2026-03-02T13:00:00.000Z", Some(PARENT)),
            answer("e1", 1),
            report("e2", 2),
        ],
    );

    let rows = logs.rows();

    assert_eq!(
        rows.iter()
            .map(|row| (row.origin, row.answers, row.tokens.output))
            .collect::<Vec<_>>(),
        // Neore's, as its parent is.
        [(Origin::Neore, 2, 7)]
    );
}

/// What a session says a sub-agent used, under the id of its run.
fn report_of(id: &str, run: &str, output: u64) -> Value {
    entry(
        "usage",
        id,
        json!({ "kind": "subagent", "provider": "anthropic", "model": "claude-a", "note": format!("code reviewer {run}"), "usage": usage(10, output) }),
    )
}

#[test]
fn rule_19_a_sub_agents_session_in_a_folder_of_its_own_is_found_by_its_run() {
    let mut logs = Logs::new("rule19-run");
    let origins = |logs: &Logs| -> Vec<_> {
        logs.rows()
            .into_iter()
            .map(|row| (row.origin, row.answers, row.tokens.output))
            .collect()
    };

    logs.neore.insert("parent-1".into());
    logs.file(
        &format!("pi/--work--/{PARENT}.jsonl"),
        &[
            started("parent-1"),
            answer("e1", 1),
            report_of("e2", "run-a", 2),
            // This one kept no session, so what its parent says is all there is.
            report_of("e3", "run-b", 4),
        ],
    );
    logs.file(
        "pi/subagent/run-a/run-0/session.jsonl",
        &[
            started("child-1"),
            answer("c1", 8),
            report_of("c2", "run-c", 16),
        ],
    );
    // Its own sub-agent: Neore's too, however deep.
    logs.file(
        "pi/subagent/run-c/run-0/session.jsonl",
        &[started("child-2"), answer("d1", 32)],
    );
    logs.file(
        "pi/subagent/run-z/run-0/session.jsonl",
        &[started("child-3"), answer("f1", 64)],
    );

    assert_eq!(
        origins(&logs),
        [(Origin::Neore, 4, 1 + 4 + 8 + 32), (Origin::Outside, 1, 64)]
    );

    // Neore forked a session of the person's: the sub-agent that one had is the person's still.
    logs.neore = HashSet::from(["fork-1".into()]);
    logs.file(
        "pi/--work--/a_fork-1.jsonl",
        &[
            session("fork-1", "2026-03-02T13:00:00.000Z", Some(PARENT)),
            answer("e1", 1),
            report_of("e2", "run-a", 2),
        ],
    );
    assert_eq!(origins(&logs), [(Origin::Outside, 5, 1 + 4 + 8 + 32 + 64)]);
}

#[test]
fn rule_19_only_a_session_proves_that_a_sub_agent_kept_one() {
    let logs = Logs::new("rule19-proof");

    logs.file(
        &format!("pi/--work--/{PARENT}.jsonl"),
        &[started("parent-1"), report_of("e1", "run-a", 2)],
    );
    logs.file(
        &format!("pi/--work--/{PARENT}/run-a/events.jsonl"),
        &[json!({ "type": "started" })],
    );

    assert_eq!(found(&logs), [row("claude-a", 1, 2)]);
}

#[test]
fn rule_20_the_kinds_of_tokens_do_not_overlap_and_the_price_is_the_lists_own() {
    let logs = Logs::new("rule20");
    let used = |usage| with(answer("e1", 1), json!({ "message": { "usage": usage } }));

    logs.file(
        "pi/--work--/a_s1.jsonl",
        &[
            started("s1"),
            used(json!({ "input": 100, "output": 50, "cacheRead": 1000, "cacheWrite": 30, "cacheWrite1h": 20, "reasoning": 40, "cost": { "total": 99 } })),
        ],
    );

    let row = logs.row();

    assert_eq!(counts(&row), [100, 1000, 10, 20, 50, 40]);
    // 100 at 10 dollars a million, 1000 at 1, 10 at 12.5, 20 at 20 and 50 at 50.
    assert_eq!(row.cost, Some((1000 + 1000 + 125 + 400 + 2500) * PICO));
}

#[test]
fn rule_21_a_model_is_the_one_that_answered_and_only_the_price_list_names_it() {
    let logs = Logs::new("rule21");
    let called = |id, model: Value| with(answer(id, 1), json!({ "message": model }));

    logs.file(
        "pi/--work--/a_s1.jsonl",
        &[
            started("s1"),
            called(
                "e1",
                json!({ "model": "auto", "responseModel": "claude-b-20260101" }),
            ),
            called("e2", json!({ "model": "claude-b", "responseModel": "" })),
            called(
                "e3",
                json!({ "provider": "llama-cpp", "model": "payroll-draft.gguf" }),
            ),
        ],
    );

    assert_eq!(found(&logs), [row("claude-b", 2, 2), row("other", 1, 1)]);
}

#[test]
fn a_line_that_cannot_be_right_and_a_file_that_is_no_session_are_unread() {
    let logs = Logs::new("pi-broken");
    let broken = |usage| with(answer("e2", 1), json!({ "message": { "usage": usage } }));

    logs.file(
        "pi/--work--/a_s1.jsonl",
        &[
            started("s1"),
            answer("e1", 1),
            broken(json!({ "input": -5 })),
            broken(json!({ "input": 2_000_000_000_u64 })),
            at(answer("e3", 1), "tomorrow"),
        ],
    );
    logs.file("pi/--work--/events.jsonl", &[answer("e4", 1)]);

    let usage = logs.read();

    assert_eq!((usage.rows[0].answers, usage.unread_lines), (1, 4));
}

#[test]
fn a_session_whose_header_has_an_impossible_time_is_unread() {
    let logs = Logs::new("pi-header");

    logs.file(
        "pi/--work--/a_s1.jsonl",
        &[
            session("s1", "1970-01-01T00:00:00.000Z", None),
            answer("e1", 1),
        ],
    );

    let usage = logs.read();

    assert_eq!((usage.rows.len(), usage.unread_lines), (0, 2));
}

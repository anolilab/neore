use super::*;

fn lines(records: &[Record]) -> Vec<Value> {
    records.iter().map(Record::to_json).collect()
}

fn header() -> Record {
    Record::Header {
        v: store::FORMAT,
        id: "x".into(),
        cwd: "/w".into(),
        at: 0,
    }
}

fn user(text: &str) -> Message {
    Message {
        role: Role::User,
        blocks: vec![Block::Text(text.into())],
    }
}

fn reply(blocks: Vec<Block>) -> Record {
    Record::Reply {
        message: Message {
            role: Role::Assistant,
            blocks,
        },
    }
}

fn call(id: &str) -> Block {
    Block::ToolUse {
        id: id.into(),
        name: "bash".into(),
        input: json!({}),
    }
}

fn said(text: &str) -> Record {
    reply(vec![Block::Text(text.into())])
}

fn prompt(text: &str) -> Record {
    Record::Prompt { text: text.into() }
}

fn steer(text: &str) -> Record {
    Record::Steer { text: text.into() }
}

fn result(id: &str, content: &str) -> Record {
    Record::Result {
        handle: None,
        id: id.into(),
        content: content.into(),
        is_error: false,
    }
}

fn end() -> Record {
    Record::End {
        why: "end_turn".into(),
    }
}

fn start(id: &str) -> Record {
    Record::Start { id: id.into() }
}

fn text_of(message: &Message) -> String {
    message
        .blocks
        .iter()
        .map(|block| match block {
            Block::Text(text) => text.clone(),
            Block::ToolResult { content, .. } => format!("result:{content}"),
            Block::ToolUse { id, .. } => format!("use:{id}"),
            _ => String::new(),
        })
        .collect::<Vec<_>>()
        .join("|")
}

fn texts(messages: &[Message]) -> Vec<String> {
    messages.iter().map(text_of).collect()
}

/// The session's lines as a person would have them after `loads` loads that each found the same turn cut off, with `goes_on`
/// prompts that went on with it between them.
fn cut_off() -> Vec<Record> {
    vec![
        header(),
        prompt("first"),
        said("ok"),
        end(),
        prompt("crashes"),
        reply(vec![call("c")]),
        start("c"),
    ]
}

#[test]
fn every_kind_of_line_goes_through_json_and_back() {
    for record in [
        header(),
        Record::Config {
            model: "a:b".into(),
            effort: "high".into(),
            mode: "plan".into(),
        },
        prompt("p"),
        steer("s"),
        Record::Cost { spent: u64::MAX },
        reply(vec![Block::Text("t".into()), call("c")]),
        start("c"),
        Record::Result {
            handle: None,
            id: "c".into(),
            content: "r".into(),
            is_error: true,
        },
        end(),
        Record::Splice {
            cut: 2,
            lead: Lead {
                summary: "s".into(),
                prompts: vec!["a".into()],
            },
        },
        Record::Resume,
        Record::Abandon { note: "n".into() },
        Record::Stopped { why: "w".into() },
    ] {
        assert_eq!(Record::from_json(&record.to_json()), Some(record));
    }

    // A kind or a line this build does not know is left out, not an error.
    assert_eq!(Record::from_json(&json!({ "t": "from-the-future" })), None);
    assert_eq!(Record::from_json(&json!({ "t": "prompt" })), None);
}

#[test]
fn a_finished_conversation_comes_back_as_it_was() {
    let restored = restore(&lines(&[
        header(),
        Record::Config {
            model: "anthropic:m".into(),
            effort: "high".into(),
            mode: "plan".into(),
        },
        prompt("list the files"),
        reply(vec![call("c1")]),
        start("c1"),
        Record::Result {
            handle: None,
            id: "c1".into(),
            content: "a.txt".into(),
            is_error: false,
        },
        said("one file"),
        end(),
    ]))
    .unwrap();

    assert_eq!(restored.model.as_deref(), Some("anthropic:m"));
    assert_eq!(restored.mode.as_deref(), Some("plan"));
    assert_eq!(restored.history, restored.transcript);
    assert_eq!(
        texts(&restored.history),
        ["list the files", "use:c1", "result:a.txt", "one file"]
    );
    assert!(restored.repairs.is_empty() && !restored.join_next_prompt);
}

#[test]
fn a_call_that_was_recorded_and_has_no_result_is_unknown_and_one_that_never_started_is_not_run() {
    let restored = restore(&lines(&[
        header(),
        prompt("do it"),
        reply(vec![call("ran"), call("later")]),
        start("ran"),
    ]))
    .unwrap();

    // One result per call, in the order of the calls, and what the model reads is the plan's own words.
    assert_eq!(
        restored.history.last().unwrap().blocks,
        vec![
            Block::ToolResult {
                id: "ran".into(),
                content: UNKNOWN_OUTCOME.into(),
                is_error: true
            },
            Block::ToolResult {
                id: "later".into(),
                content: NOT_RUN.into(),
                is_error: true
            },
        ]
    );
    assert!(
        UNKNOWN_OUTCOME.contains("its effect is unknown")
            && UNKNOWN_OUTCOME.contains("check before repeating it")
    );
    assert_eq!(restored.repairs.len(), 3);
    assert_eq!(restored.repairs[2], Record::Resume);
    assert!(fold::pairs(&restored.history).is_ok());
    assert!(restored.join_next_prompt);
}

#[test]
fn what_a_load_wrote_is_read_back_the_same_way_and_does_not_make_the_calls_unknown_twice() {
    let mut records = cut_off();
    let first = restore(&lines(&records)).unwrap();

    records.extend(first.repairs.clone());

    let second = restore(&lines(&records)).unwrap();

    assert_eq!(second.history, first.history);
    assert_eq!(second.repairs, vec![Record::Resume]);
}

#[test]
fn a_load_alone_never_gives_a_turn_up_however_often_it_happens() {
    let mut records = cut_off();

    for load in 1..=10 {
        let restored = restore(&lines(&records)).unwrap();

        assert!(
            restored
                .repairs
                .iter()
                .all(|line| !matches!(line, Record::Abandon { .. })),
            "load {load}"
        );
        assert_eq!(
            texts(&restored.history).len(),
            5,
            "load {load}: nothing was cut"
        );
        records.extend(restored.repairs);
    }
}

#[test]
fn a_turn_the_person_goes_on_with_and_that_ends_the_agent_again_is_given_up_at_the_third_end() {
    let mut records = cut_off();

    // Load 1: the first end. The person goes on with it, and it ends the agent again.
    let restored = restore(&lines(&records)).unwrap();

    assert!(!restored
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));
    records.extend(restored.repairs);
    records.extend([prompt("go on"), reply(vec![call("d")]), start("d")]);

    // Load 2: the second end.
    let restored = restore(&lines(&records)).unwrap();

    assert!(!restored
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));
    records.extend(restored.repairs);
    records.extend([prompt("again"), reply(vec![call("e")]), start("e")]);

    // Load 3: the third end, and the turn is given up.
    let restored = restore(&lines(&records)).unwrap();
    let Some(Record::Abandon { note }) = restored
        .repairs
        .iter()
        .find(|line| matches!(line, Record::Abandon { .. }))
    else {
        panic!("not given up: {:?}", restored.repairs);
    };

    assert!(note.contains("3 times"), "{note}");

    // The model's history is the turn's first prompt and the note; the host is still shown everything.
    let sent = texts(&restored.history);

    assert_eq!(sent.len(), 4);
    assert_eq!(&sent[..3], ["first", "ok", "crashes"]);
    assert!(sent[3].contains("3 times"));
    assert!(restored
        .transcript
        .iter()
        .any(|message| text_of(message).contains("use:e")));
    assert!(fold::pairs(&restored.history).is_ok());

    // Written, the turn is over, and a later load does not look at it again.
    records.extend(restored.repairs);

    let later = restore(&lines(&records)).unwrap();

    assert!(later.repairs.is_empty());
    assert_eq!(later.history, restored.history);
}

#[test]
fn a_turn_given_up_does_not_count_against_the_next_one() {
    let mut records = cut_off();

    // Two more ends of the same turn, and it is given up.
    for (text, id) in [("go on", "d"), ("again", "e")] {
        records.extend(restore(&lines(&records)).unwrap().repairs);
        records.extend([prompt(text), reply(vec![call(id)]), start(id)]);
    }

    let given_up = restore(&lines(&records)).unwrap();

    assert!(given_up
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));
    records.extend(given_up.repairs);

    // A new turn that is cut off once is resumed, with its steps kept.
    records.extend([prompt("something else"), reply(vec![call("f")]), start("f")]);

    let restored = restore(&lines(&records)).unwrap();

    assert_eq!(restored.repairs.last(), Some(&Record::Resume));
    assert!(!restored
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));
    assert!(texts(&restored.history).contains(&"use:f".to_owned()));
}

#[test]
fn a_turn_that_ends_normally_starts_the_count_again() {
    let mut records = cut_off();

    records.extend(restore(&lines(&records)).unwrap().repairs);
    records.extend([prompt("go on"), said("done"), end()]);
    records.extend([prompt("next"), reply(vec![call("f")]), start("f")]);

    let restored = restore(&lines(&records)).unwrap();

    // One end of this turn, not three: the earlier turn finished.
    assert!(!restored
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));
}

#[test]
fn a_prompt_joins_the_message_before_it_in_a_derived_history_as_in_a_live_one() {
    // The live session: the same lines, built with `add_prompt` as `Agent::prompt` builds them.
    let mut live = vec![user("run it")];

    live.push(Message {
        role: Role::Assistant,
        blocks: vec![call("c")],
    });
    live.push(Message {
        role: Role::User,
        blocks: vec![Block::ToolResult {
            id: "c".into(),
            content: UNKNOWN_OUTCOME.into(),
            is_error: true,
        }],
    });
    // After the load: joined to the message of results.
    add_prompt(&mut live, "did it run?", true);
    live.push(Message {
        role: Role::Assistant,
        blocks: vec![Block::Text("checked".into())],
    });
    add_prompt(&mut live, "thanks", false);

    let mut records = vec![
        header(),
        prompt("run it"),
        reply(vec![call("c")]),
        start("c"),
    ];

    records.extend(restore(&lines(&records)).unwrap().repairs);
    records.extend([
        prompt("did it run?"),
        said("checked"),
        end(),
        prompt("thanks"),
    ]);

    let restored = restore(&lines(&records)).unwrap();

    assert_eq!(restored.history, live);
    assert_eq!(restored.history.len(), 5);

    // A splice recorded against the live history cuts the same messages in the derived one: nothing is left unpaired.
    let lead = Lead {
        summary: "S".into(),
        prompts: vec!["run it".into()],
    };

    records.push(Record::Splice {
        cut: 3,
        lead: lead.clone(),
    });

    let spliced = restore(&lines(&records)).unwrap();
    let mut expected = vec![fold::leading(&lead)];

    expected.extend(live[3..].iter().cloned());

    assert_eq!(spliced.history, expected);
    assert_eq!(spliced.lead, Some(lead));
    assert!(fold::pairs(&spliced.history).is_ok());
}

#[test]
fn a_compaction_is_a_splice_of_the_history_and_not_of_what_the_host_is_shown() {
    let lead = Lead {
        summary: "SUMMARY".into(),
        prompts: vec!["one".into()],
    };
    let restored = restore(&lines(&[
        header(),
        prompt("one"),
        said("a"),
        end(),
        prompt("two"),
        said("b"),
        end(),
        Record::Splice {
            cut: 2,
            lead: lead.clone(),
        },
        prompt("three"),
        said("c"),
        end(),
    ]))
    .unwrap();
    let sent = texts(&restored.history);

    assert!(sent[0].contains("SUMMARY"));
    assert_eq!(&sent[1..], ["two", "b", "three", "c"]);
    assert_eq!(
        texts(&restored.transcript),
        ["one", "a", "two", "b", "three", "c"]
    );
    assert_eq!(restored.lead, Some(lead));
}

#[test]
fn a_record_from_another_format_with_no_header_or_that_stopped_is_not_loaded_as_complete() {
    assert!(restore(&[]).is_err());
    assert!(restore(&lines(&[Record::Header {
        v: 99,
        id: "x".into(),
        cwd: "/w".into(),
        at: 0
    }]))
    .is_err());
    assert!(restore(&lines(&[prompt("x")])).is_err());
    assert!(restore(&lines(&[header()])).unwrap().stopped.is_none());
    assert_eq!(
        restore(&lines(&[
            header(),
            prompt("x"),
            Record::Stopped { why: "full".into() }
        ]))
        .unwrap()
        .stopped
        .as_deref(),
        Some("full")
    );
}

#[test]
fn a_turn_the_provider_refused_is_not_in_the_history_a_load_builds() {
    let refused = Record::End {
        why: "blocked".into(),
    };
    let records = vec![
        header(),
        prompt("fine"),
        said("ok"),
        end(),
        prompt("the refused words"),
        refused,
        prompt("again"),
        said("ok again"),
        end(),
    ];
    let restored = restore(&lines(&records)).unwrap();
    let texts: Vec<String> = restored.history.iter().map(text_of).collect();

    assert_eq!(texts, ["fine", "ok", "again", "ok again"]);
    // What the person was shown stays in the transcript they can scroll.
    assert!(restored
        .transcript
        .iter()
        .any(|message| text_of(message) == "the refused words"));
}

#[test]
fn a_turn_a_load_found_open_remembers_where_it_began_so_a_refusal_takes_all_of_it_out() {
    let restored = restore(&lines(&cut_off())).unwrap();

    // first, ok, then the open turn: its prompt, its call and the call's made-up result.
    assert_eq!(restored.turn_start, 2);
    assert!(restored.join_next_prompt);
    assert_eq!(
        texts(&restored.history[..restored.turn_start]),
        ["first", "ok"]
    );
    assert!(fold::pairs(&restored.history[..restored.turn_start]).is_ok());

    // Nothing is open after a finished turn: the next prompt is its own turn.
    let finished = restore(&lines(&[header(), prompt("a"), said("b"), end()])).unwrap();

    assert_eq!(finished.turn_start, finished.history.len());
    assert!(!finished.join_next_prompt);
}

#[test]
fn a_refusal_after_a_compaction_leaves_the_summary_and_what_came_before_the_turn() {
    let lead = Lead {
        summary: "SUMMARY".into(),
        prompts: vec!["one".into()],
    };
    let restored = restore(&lines(&[
        header(),
        prompt("one"),
        said("a"),
        end(),
        prompt("two"),
        said("b"),
        Record::Splice {
            cut: 2,
            lead: lead.clone(),
        },
        Record::End {
            why: "blocked".into(),
        },
        prompt("three"),
        said("c"),
        end(),
    ]))
    .unwrap();
    let sent = texts(&restored.history);

    assert!(sent[0].contains("SUMMARY"), "{sent:?}");
    assert_eq!(&sent[1..], ["three", "c"]);
    assert_eq!(restored.lead, Some(lead));
}

#[test]
fn a_refusal_of_a_turn_the_summary_swallowed_leaves_nothing_and_no_summary_to_head_it() {
    let lead = Lead {
        summary: "SUMMARY".into(),
        prompts: vec!["one".into(), "two".into()],
    };
    let restored = restore(&lines(&[
        header(),
        prompt("one"),
        said("a"),
        end(),
        prompt("two"),
        said("b"),
        // The summary holds the turn's opening words, so a refusal of the turn takes it out as well.
        Record::Splice { cut: 4, lead },
        Record::End {
            why: "blocked".into(),
        },
        prompt("three"),
        said("c"),
        end(),
    ]))
    .unwrap();

    assert_eq!(texts(&restored.history), ["three", "c"]);
    assert_eq!(restored.lead, None);
}

#[test]
fn the_start_of_the_open_turn_moves_with_the_messages_a_summary_replaces() {
    // Still after the summary: it moves up by what the summary took out, less the summary itself.
    assert_eq!(fold::turn_start_after(6, 4), 3);
    assert_eq!(fold::turn_start_after(4, 4), 1);
    // Inside what the summary replaced: at the summary.
    assert_eq!(fold::turn_start_after(3, 4), 0);
    assert_eq!(fold::turn_start_after(0, 1), 0);
}

fn result_with(id: &str, content: &str, handle: Option<u32>) -> Record {
    Record::Result {
        id: id.into(),
        content: content.into(),
        is_error: false,
        handle,
    }
}

#[test]
fn a_handle_is_one_more_key_of_the_result_line_and_no_line_without_one_has_it() {
    let with = result_with("c", "x", Some(7)).to_json();

    assert_eq!(with["h"], 7);
    assert_eq!(
        Record::from_json(&with),
        Some(result_with("c", "x", Some(7)))
    );
    assert!(result_with("c", "x", None).to_json().get("h").is_none());
}

#[test]
fn the_handles_of_a_derived_history_follow_their_results_through_a_splice_and_a_refused_turn() {
    let records = [
        header(),
        prompt("one"),
        reply(vec![call("a"), call("b")]),
        result_with("b", &"y".repeat(400), Some(2)),
        result_with("a", &"x".repeat(400), Some(1)),
        said("done"),
        end(),
        prompt("two"),
        reply(vec![call("a")]),
        result_with("a", &"z".repeat(400), Some(3)),
        said("done"),
        end(),
    ];
    let restored = restore(&lines(&records)).unwrap();

    // Messages: 0 prompt, 1 reply, 2 results (a, b in the order of the calls), 3 text, 4 prompt, 5 reply, 6 result, 7 text.
    assert_eq!(restored.handles[&(2, 0)], 1);
    assert_eq!(restored.handles[&(2, 1)], 2);
    assert_eq!(restored.handles[&(6, 0)], 3);
    assert_eq!(restored.next_handle, 4);

    // A splice of the first 4 messages leaves the later results where they now sit, and drops the ones it took.
    let mut spliced = records.to_vec();

    spliced.insert(
        12,
        Record::Splice {
            cut: 4,
            lead: Lead {
                summary: "s".into(),
                prompts: vec!["one".into()],
            },
        },
    );

    let restored = restore(&lines(&spliced)).unwrap();

    assert_eq!(restored.handles.len(), 1);
    assert_eq!(restored.handles[&(3, 0)], 3);
    assert_eq!(restored.next_handle, 4, "a handle is never given twice");

    // A turn the provider refused leaves the conversation, and its results' handles go with it.
    let mut refused = records.to_vec();

    *refused.last_mut().unwrap() = Record::End {
        why: "blocked".into(),
    };

    let restored = restore(&lines(&refused)).unwrap();

    assert!(!restored.handles.contains_key(&(6, 0)));
    assert_eq!(restored.handles[&(2, 0)], 1);
}

#[test]
fn a_steer_after_the_results_joins_their_message_in_both_views() {
    let restored = restore(&lines(&[
        header(),
        prompt("start"),
        reply(vec![call("c")]),
        start("c"),
        result("c", "out"),
        steer("go left instead"),
        said("left it is"),
        end(),
    ]))
    .unwrap();

    assert_eq!(restored.history, restored.transcript);
    assert_eq!(
        texts(&restored.history),
        ["start", "use:c", "result:out|go left instead", "left it is"]
    );
    assert!(fold::pairs(&restored.history).is_ok());
    assert!(restored.repairs.is_empty() && !restored.join_next_prompt);
}

#[test]
fn a_steer_after_a_reply_with_no_calls_is_a_message_of_its_own() {
    let restored = restore(&lines(&[
        header(),
        prompt("start"),
        said("done"),
        steer("one more thing"),
        said("ok"),
        end(),
    ]))
    .unwrap();

    assert_eq!(restored.history, restored.transcript);
    assert_eq!(
        texts(&restored.history),
        ["start", "done", "one more thing", "ok"]
    );
    assert_eq!(restored.history[2].role, Role::User);
}

#[test]
fn two_steers_in_a_row_are_one_message_with_two_blocks() {
    let restored = restore(&lines(&[
        header(),
        prompt("start"),
        reply(vec![call("c")]),
        start("c"),
        result("c", "out"),
        steer("a"),
        steer("b"),
        said("ok"),
        end(),
    ]))
    .unwrap();

    assert_eq!(restored.history[2].blocks.len(), 3);
    assert_eq!(texts(&restored.history)[2], "result:out|a|b");
}

#[test]
fn a_steer_moves_nothing_a_turn_counts() {
    // The turn was cut off after the steer: it is resumed, its opening message is still the first prompt, and the steer is
    // kept (joined to the message of results the load joins the next prompt to).
    let restored = restore(&lines(&[
        header(),
        prompt("start"),
        reply(vec![call("c")]),
        start("c"),
        result("c", "out"),
        steer("go left"),
    ]))
    .unwrap();

    assert_eq!(restored.repairs, vec![Record::Resume]);
    assert_eq!(restored.turn_start, 0);
    assert!(restored.join_next_prompt);
    assert_eq!(
        texts(&restored.history),
        ["start", "use:c", "result:out|go left"]
    );

    // The count of ends is the prompt's own: a turn that is steered and cut off three times is given up like any other.
    let mut records = vec![
        header(),
        prompt("start"),
        reply(vec![call("c")]),
        start("c"),
        result("c", "out"),
        steer("go left"),
    ];

    for (text, id) in [("go on", "d"), ("again", "e")] {
        records.extend(restore(&lines(&records)).unwrap().repairs);
        records.extend([prompt(text), reply(vec![call(id)]), start(id)]);
    }

    let restored = restore(&lines(&records)).unwrap();

    assert!(restored
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));
}

#[test]
fn a_turn_the_provider_refused_leaves_with_its_steer() {
    let restored = restore(&lines(&[
        header(),
        prompt("one"),
        said("a"),
        end(),
        prompt("two"),
        reply(vec![call("c")]),
        start("c"),
        result("c", "out"),
        steer("go left"),
        Record::End {
            why: "blocked".into(),
        },
    ]))
    .unwrap();

    // The whole turn is cut from what is sent; the host is still shown all of it.
    assert_eq!(texts(&restored.history), ["one", "a"]);
    assert!(texts(&restored.transcript).contains(&"result:out|go left".to_owned()));
}

#[test]
fn a_turn_given_up_takes_its_steer_with_it() {
    let mut records = cut_off();

    records.extend(restore(&lines(&records)).unwrap().repairs);
    records.extend([
        prompt("go on"),
        reply(vec![call("d")]),
        start("d"),
        result("d", "out"),
        steer("go left"),
        reply(vec![call("e")]),
        start("e"),
    ]);
    records.extend(restore(&lines(&records)).unwrap().repairs);
    records.extend([prompt("again"), reply(vec![call("f")]), start("f")]);

    let restored = restore(&lines(&records)).unwrap();

    assert!(restored
        .repairs
        .iter()
        .any(|line| matches!(line, Record::Abandon { .. })));

    let sent = texts(&restored.history);

    assert!(
        !sent.iter().any(|text| text.contains("go left")),
        "{sent:?}"
    );
    assert!(restored
        .transcript
        .iter()
        .any(|message| text_of(message).contains("go left")));
}

#[test]
fn a_steer_the_record_wrote_before_a_result_closes_the_open_calls_first() {
    // Not a line the agent writes (a steer follows the results); a record that has one must still pair every call.
    let restored = restore(&lines(&[
        header(),
        prompt("start"),
        reply(vec![call("c")]),
        start("c"),
        steer("go left"),
        said("ok"),
        end(),
    ]))
    .unwrap();

    assert!(fold::pairs(&restored.history).is_ok());
    assert_eq!(
        texts(&restored.history)[2],
        format!("result:{UNKNOWN_OUTCOME}|go left")
    );
}

#[test]
fn a_steer_line_with_no_text_is_left_out_like_any_line_that_lacks_a_field() {
    assert_eq!(Record::from_json(&json!({ "t": "steer" })), None);
}

fn cost(spent: u64) -> Record {
    Record::Cost { spent }
}

fn tally(records: &[Record]) -> (u64, bool) {
    let cost = restore(&lines(records)).unwrap().cost;

    (cost.spent, cost.whole)
}

#[test]
fn the_last_cost_line_is_what_the_session_cost_whatever_became_of_its_turn() {
    // A turn the provider refused leaves the conversation; what its calls cost was spent all the same.
    let refused = [
        header(),
        prompt("a"),
        cost(5),
        reply(vec![call("c")]),
        start("c"),
        result("c", "r"),
        Record::End {
            why: "blocked".into(),
        },
    ];

    assert_eq!(tally(&refused), (5, true));

    // The summary of a compaction has a cost and no reply; a call can end the agent before its reply is written.
    let summary = [
        header(),
        prompt("a"),
        cost(5),
        said("1"),
        end(),
        prompt("b"),
        cost(7),
        cost(9),
    ];

    assert_eq!(tally(&summary), (9, true));
    assert_eq!(tally(&[header(), prompt("a")]), (0, true));
}

#[test]
fn a_reply_with_no_cost_line_of_its_own_turn_makes_the_total_a_part() {
    assert_eq!(
        tally(&[header(), prompt("a"), said("1"), end()]),
        (0, false)
    );

    // The cost of a call whose reply was never written does not stand for the reply an older build then added.
    let taken_over = [
        header(),
        prompt("a"),
        cost(5),
        Record::Resume,
        prompt("go on"),
        said("1"),
        end(),
    ];

    assert_eq!(tally(&taken_over), (5, false));
}

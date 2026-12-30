//! OpenCode: one test per rule, on databases made here in the form its own source gives them. Every id and number is made up.

use std::sync::atomic::Ordering;

use rusqlite::{params, Connection};
use serde_json::json;

use super::*;

/// Noon of the first day.
const NOON: i64 = MONDAY + 12 * HOUR;
/// What nobody may ever see of a message.
const SAID: &str = "a private word";

/// A database OpenCode has open, with what it wrote last still in its log.
struct Database(Connection);

impl Database {
    fn open(logs: &Logs, name: &str) -> Database {
        let path = logs.at(&format!("opencode/{name}"));

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        Database::at(&path)
    }

    fn at(path: &std::path::Path) -> Database {
        let connection = Connection::open(path).unwrap();

        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 0;",
            )
            .unwrap();

        Database(connection)
    }

    /// Of version 2.
    fn new(logs: &Logs) -> Database {
        let database = Database::open(logs, "opencode.db");

        database.run(
            "CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text, parent_id text, fork_session_id text, fork_boundary text, title text, time_created integer NOT NULL);
             CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL,
                time_updated integer NOT NULL, data text NOT NULL);
             CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
             CREATE INDEX session_message_time_created_idx ON session_message (time_created);
             CREATE TABLE session_part (message_id text NOT NULL, ordinal integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));
             CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL, seq integer NOT NULL, created integer DEFAULT 0 NOT NULL, type text NOT NULL, data text NOT NULL);
             CREATE INDEX event_aggregate_type_seq_idx ON event (aggregate_id, type, seq);",
        );
        database
    }

    /// Adds the tables of version 1.
    fn with_the_old_tables(self) -> Database {
        self.run(
            "CREATE TABLE session (id text PRIMARY KEY, project_id text, parent_id text, title text, version text, time_created integer NOT NULL);
             CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
             CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);",
        );
        self
    }

    fn run(&self, statements: &str) {
        self.0.execute_batch(statements).unwrap();
    }

    /// A session made an hour before noon.
    fn session(&self, id: &str) {
        self.session_of(id, None, None, NOON - HOUR);
    }

    fn session_of(&self, id: &str, parent: Option<&str>, fork_of: Option<&str>, made: i64) {
        self.0
            .execute(
                "INSERT INTO session_v2 (id, parent_id, fork_session_id, title, time_created) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, parent, fork_of, SAID, made],
            )
            .unwrap();
    }

    fn message(&self, id: &str, session: &str, kind: &str, time: i64, data: &Value) {
        self.0
            .execute(
                "INSERT INTO session_message VALUES (?1, ?2, ?3, (SELECT count(*) FROM session_message), ?4, ?4, ?5)",
                params![id, session, kind, time, data.to_string()],
            )
            .unwrap();
    }

    fn event(&self, id: &str, session: &str, kind: &str, data: &Value) {
        self.0
            .execute(
                "INSERT INTO event VALUES (?1, ?2, (SELECT count(*) FROM event), ?3, ?4, ?5)",
                params![id, session, NOON, kind, data.to_string()],
            )
            .unwrap();
    }

    fn old_session(&self, id: &str, made: i64) {
        self.0
            .execute(
                "INSERT INTO session (id, title, time_created) VALUES (?1, ?2, ?3)",
                params![id, SAID, made],
            )
            .unwrap();
    }

    fn old_message(&self, id: &str, session: &str, data: &Value) {
        self.0
            .execute(
                "INSERT INTO message VALUES (?1, ?2, ?3, ?3, ?4)",
                params![id, session, NOON, data.to_string()],
            )
            .unwrap();
    }
}

fn tokens(input: u64, output: u64) -> Value {
    json!({ "input": input, "output": output, "reasoning": 0, "cache": { "read": 0, "write": 0 } })
}

/// What a message of an answer holds in version 2: 10 tokens in and `output` out, complete a second after `time`.
fn said(time: i64, output: u64) -> Value {
    json!({
        "agent": "build",
        "model": { "providerID": "anthropic", "id": "claude-a", "variant": "default" },
        "content": [{ "type": "text", "text": SAID }],
        "finish": "stop",
        "cost": 99,
        "tokens": tokens(10, output),
        "time": { "created": time, "completed": time + SECOND },
    })
}

/// The same in version 1 from 1.4 on.
fn said_before(output: u64) -> Value {
    json!({
        "role": "assistant",
        "providerID": "anthropic",
        "modelID": "claude-a",
        "path": { "cwd": "/a/private/folder", "root": "/" },
        "finish": "stop",
        "cost": 99,
        "tokens": with(tokens(10, output), json!({ "total": 10 + output })),
        "time": { "created": NOON, "completed": NOON + SECOND },
    })
}

/// `(model, origin, answers, output)` of every row.
fn found(logs: &Logs) -> Vec<(String, Origin, u64, u64)> {
    logs.rows()
        .into_iter()
        .map(|row| {
            assert_eq!(row.agent, Agent::OpenCode);

            (row.model, row.origin, row.answers, row.tokens.output)
        })
        .collect()
}

fn outside(model: &str, answers: u64, output: u64) -> (String, Origin, u64, u64) {
    (model.to_owned(), Origin::Outside, answers, output)
}

#[test]
fn rule_22_an_answer_counts_with_its_reasoning_beside_the_output_and_so_do_the_requests_beside_the_chat(
) {
    let logs = Logs::new("rule22");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message(
        "msg_1",
        "ses_1",
        "assistant",
        NOON,
        &with(
            said(NOON, 5),
            json!({ "tokens": { "reasoning": 3, "cache": { "read": 100, "write": 20 } } }),
        ),
    );

    let row = logs.row();

    assert_eq!(counts(&row), [10, 100, 20, 0, 8, 3]);
    // By the price list: the row's own 99 dollars are not looked at.
    assert_eq!(
        row.cost,
        Some(10 * 10 * PICO + 100 * PICO + 20 * 12_500_000 + 8 * 50 * PICO)
    );

    // One that is being written, one that failed at once, and what a person said: no answers.
    let mut open = said(NOON, 0);

    open.as_object_mut()
        .unwrap()
        .retain(|key, _| !["finish", "tokens"].contains(&key.as_str()));
    database.message("msg_2", "ses_1", "assistant", NOON, &open);
    database.message(
        "msg_3",
        "ses_1",
        "assistant",
        NOON,
        &with(
            open.clone(),
            json!({ "finish": "error", "tokens": tokens(0, 0) }),
        ),
    );
    // One that was stopped, or failed on the way: OpenCode saves no counts of it.
    database.message(
        "msg_stopped",
        "ses_1",
        "assistant",
        NOON,
        &with(open, json!({ "finish": "error" })),
    );
    database.message("msg_4", "ses_1", "user", NOON, &said(NOON, 1000));
    assert_eq!(found(&logs), [outside("claude-a", 1, 8)]);

    // A compaction names its model, and is told of by an event as well. A title and a tool's question are told of by that alone.
    let recorded = |source: &str| json!({ "sessionID": "ses_1", "source": source, "cost": 99, "tokens": tokens(1, 30) });

    database.message(
        "msg_5",
        "ses_1",
        "compaction",
        NOON,
        &json!({ "status": "completed", "summary": SAID, "model": { "providerID": "anthropic", "id": "claude-b" }, "tokens": tokens(1, 30), "time": { "created": NOON } }),
    );
    database.event(
        "evt_1",
        "ses_1",
        "session.usage.recorded.1",
        &recorded("compaction"),
    );
    database.event(
        "evt_2",
        "ses_1",
        "session.usage.recorded.1",
        &recorded("title"),
    );
    database.event(
        "evt_3",
        "ses_1",
        "session.usage.recorded.1",
        &recorded("generate"),
    );
    database.event(
        "evt_4",
        "ses_1",
        "session.usage.recorded_other.1",
        &recorded("title"),
    );
    assert_eq!(
        found(&logs),
        [
            outside("claude-a", 1, 8),
            outside("claude-b", 1, 30),
            outside("unknown", 2, 60),
        ]
    );
}

#[test]
fn rule_23_an_answer_that_is_in_the_files_the_old_tables_and_the_new_ones_counts_once() {
    let logs = Logs::new("rule23");
    let database = Database::new(&logs).with_the_old_tables();
    // Version 1.3 counted the reasoning in the output, which its total shows. That is lost where the session was carried over.
    let held = with(said_before(50), json!({ "tokens": { "reasoning": 40 } }));

    database.old_session("ses_1", NOON - HOUR);
    database.old_message("msg_1", "ses_1", &held);
    assert_eq!(counts(&logs.row()), [10, 0, 0, 0, 50, 40]);

    // Since version 1.4 it stands beside it.
    database.old_message(
        "msg_2",
        "ses_1",
        &with(
            said_before(7),
            json!({ "tokens": { "reasoning": 2, "total": 19 } }),
        ),
    );
    assert_eq!(found(&logs), [outside("claude-a", 2, 59)]);

    database.session("ses_1");
    database.message(
        "msg_1",
        "ses_1",
        "assistant",
        NOON,
        &with(said(NOON, 50), json!({ "tokens": { "reasoning": 40 } })),
    );
    assert_eq!(found(&logs), [outside("claude-a", 2, 59)]);

    // The files of the versions before 1.2 stay where they were. They have no total, and the output held the reasoning.
    let mut file = with(said_before(50), json!({ "tokens": { "reasoning": 40 } }));

    file["tokens"].as_object_mut().unwrap().remove("total");
    logs.text(
        "opencode/storage/message/ses_1/msg_1.json",
        &serde_json::to_string_pretty(&file).unwrap(),
    );
    logs.text(
        "opencode/storage/message/ses_1/msg_9.json",
        &serde_json::to_string_pretty(&with(file, json!({ "modelID": "claude-b" }))).unwrap(),
    );
    logs.text(
        "opencode/storage/message/ses_1/msg_8.json",
        r#"{ "role": "user", "time": { "created": 1 } }"#,
    );
    // Not asked for: what was said, and what is no log.
    logs.text("opencode/storage/part/msg_1/prt_1.json", "broken");
    logs.text("opencode/log/dev.json", "broken");
    assert_eq!(
        found(&logs),
        [outside("claude-a", 2, 59), outside("claude-b", 1, 50)]
    );

    // A database of another release has other sessions, and one that was carried over.
    let other = Database::open(&logs, "opencode-dev.db").with_the_old_tables();

    other.old_session("ses_1", NOON - HOUR);
    other.old_message("msg_1", "ses_1", &held);
    other.old_message("msg_7", "ses_1", &said_before(1));
    assert_eq!(
        found(&logs),
        [outside("claude-a", 3, 60), outside("claude-b", 1, 50)]
    );
}

#[test]
fn rule_24_what_a_fork_copied_counts_once_and_belongs_to_the_session_it_was_said_in() {
    let mut logs = Logs::new("rule24");
    let database = Database::new(&logs).with_the_old_tables();
    let neore = |answers, output| ("claude-a".to_owned(), Origin::Neore, answers, output);

    logs.neore.insert("ses_1".into());
    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));
    // A person forked it, and forked the fork: each copies what came before, under new ids, and goes on.
    database.session_of("ses_2", None, Some("ses_1"), NOON + HOUR);
    database.message("msg_a_0", "ses_2", "assistant", NOON, &said(NOON, 5));

    let later = NOON + 2 * HOUR;

    database.message("msg_2", "ses_2", "assistant", later, &said(later, 7));
    database.session_of("ses_3", None, Some("ses_2"), NOON + 3 * HOUR);
    database.message("msg_b_0", "ses_3", "assistant", NOON, &said(NOON, 5));
    database.message("msg_b_1", "ses_3", "assistant", later, &said(later, 7));

    let whole = [neore(1, 5), outside("claude-a", 1, 7)];

    assert_eq!(found(&logs), whole);

    let with_all = logs.rows();

    // The first session is deleted: what was said in it was used, and is still its own.
    database.run("DELETE FROM session_message WHERE session_id = 'ses_1'; DELETE FROM session_v2 WHERE id = 'ses_1';");
    assert_eq!(found(&logs), whole);
    // The answer of the fork itself has the id it had.
    assert_eq!(logs.rows()[1].check, with_all[1].check);

    // Two sub-agents that began at the same moment, and used the same, are two.
    database.run("DELETE FROM session_message; DELETE FROM session_v2;");

    for (id, ends) in [("ses_4", 1), ("ses_5", 2)] {
        database.session(id);
        database.message(
            &format!("msg_{id}"),
            id,
            "assistant",
            NOON,
            &with(
                said(NOON, 5),
                json!({ "time": { "completed": NOON + ends * SECOND } }),
            ),
        );
    }

    assert_eq!(found(&logs), [outside("claude-a", 2, 10)]);

    // And so are two in one session.
    database.message("msg_twice", "ses_4", "assistant", NOON, &said(NOON, 5));
    assert_eq!(found(&logs), [outside("claude-a", 3, 15)]);

    // Version 1 names no fork. The same beginning and end, model and counts in another session are a copy.
    database.run("DELETE FROM session_message; DELETE FROM session_v2;");
    logs.neore.insert("ses_6".into());
    database.old_session("ses_6", NOON - HOUR);
    database.old_session("ses_7", NOON + HOUR);
    database.old_message("msg_6", "ses_6", &said_before(5));
    database.old_message("msg_7", "ses_7", &said_before(5));
    assert_eq!(found(&logs), [neore(1, 5)]);
}

#[test]
fn a_sub_agent_of_a_session_of_neore_is_neores_at_any_depth() {
    let mut logs = Logs::new("opencode-sub-agents");
    let database = Database::new(&logs);

    logs.neore.insert("ses_1".into());
    database.session_of("ses_2", Some("ses_1"), None, NOON);
    database.session_of("ses_3", Some("ses_2"), None, NOON);
    // Its own parents in a circle, which no reading may follow for ever.
    database.session_of("ses_4", Some("ses_5"), None, NOON);
    database.session_of("ses_5", Some("ses_4"), None, NOON);
    database.message("msg_3", "ses_3", "assistant", NOON, &said(NOON, 5));
    database.message("msg_4", "ses_4", "assistant", NOON, &said(NOON, 6));
    logs.text(
        "opencode/storage/session/project/ses_6.json",
        &json!({ "id": "ses_6", "parentID": "ses_3", "title": SAID, "time": { "created": NOON } })
            .to_string(),
    );
    logs.text(
        "opencode/storage/message/ses_6/msg_6.json",
        &said_before(7).to_string(),
    );

    assert_eq!(
        found(&logs),
        [
            ("claude-a".to_owned(), Origin::Neore, 2, 12),
            outside("claude-a", 1, 6)
        ]
    );
}

#[test]
fn rule_25_what_it_ran_through_claude_code_is_claude_codes_to_count() {
    let logs = Logs::new("rule25");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));
    database.message(
        "msg_2",
        "ses_1",
        "assistant",
        NOON,
        &with(
            said(NOON, 6),
            json!({ "model": { "providerID": "claude-agent", "id": "opus" } }),
        ),
    );
    assert_eq!(found(&logs), [outside("claude-a", 1, 5)]);

    // It keeps no log of a compaction, so that is counted here.
    database.message(
        "msg_3",
        "ses_1",
        "compaction",
        NOON,
        &json!({ "status": "completed", "model": { "providerID": "claude-agent", "id": "opus" }, "tokens": tokens(10, 30), "time": { "created": NOON } }),
    );
    assert_eq!(
        found(&logs),
        [outside("claude-a", 1, 5), outside("other", 1, 30)]
    );
}

#[test]
fn rule_26_a_form_that_is_not_known_is_unread_and_nothing_is_guessed() {
    let logs = Logs::new("rule26");
    let unread = || {
        let usage = logs.read();

        assert_eq!(usage.rows, []);
        (
            usage.unread_databases,
            usage.unread_files,
            usage.unread_lines,
        )
    };
    let database = Database::new(&logs);

    database.session("ses_1");

    // Answers without what an answer has, or with something else in its place.
    let mut renamed = said(NOON, 5);

    renamed.as_object_mut().unwrap().remove("tokens");
    renamed["usage"] = tokens(10, 5);
    database.message("msg_1", "ses_1", "assistant", NOON, &renamed);

    for (index, broken) in [
        json!({ "tokens": { "input": "10" } }),
        json!({ "tokens": { "input": 1e300 } }),
        json!({ "model": { "id": { "name": "claude-a" } } }),
    ]
    .into_iter()
    .enumerate()
    {
        let data = with(said(NOON, 5), broken);

        database.message(&format!("msg_b{index}"), "ses_1", "assistant", NOON, &data);
    }

    database.run(&format!(
        "INSERT INTO session_message VALUES ('msg_c', 'ses_1', 'assistant', 99, {NOON}, {NOON}, '{{ broken')"
    ));
    assert_eq!(unread(), (0, 0, 5));

    // The tables of a later form, beside the ones that are known.
    database.run("DELETE FROM session_message");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));
    database.run("CREATE TABLE session_v3 (id text)");
    assert_eq!(unread(), (1, 1, 0));
    database.run("DROP TABLE session_v3");
    assert_eq!(logs.row().answers, 1);

    // Another column, other tables.
    database.run("ALTER TABLE session_message RENAME COLUMN data TO content");
    assert_eq!(unread(), (1, 1, 0));
    database.run("DROP TABLE session_message; DROP TABLE session_v2;");
    assert_eq!(unread(), (1, 1, 0));
    drop(database);

    // No database at all, an empty one, and one that keeps no write-ahead log.
    logs.text("opencode/opencode.db", "a private note, longer than the header of a database would be: ........................................");
    assert_eq!(unread(), (1, 1, 0));
    logs.text("opencode/opencode.db", "");
    assert_eq!(unread(), (0, 0, 0));

    let plain = Connection::open(logs.at("opencode/opencode-local.db")).unwrap();

    plain
        .execute_batch("CREATE TABLE session (id text)")
        .unwrap();
    assert_eq!(unread(), (1, 1, 0));
}

#[test]
fn no_text_of_a_message_is_in_what_a_reading_gives() {
    let logs = Logs::new("opencode-text");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));
    database.message(
        "msg_2",
        "ses_1",
        "assistant",
        NOON,
        &with(said(NOON, 5), json!({ "model": { "id": SAID } })),
    );
    database.run("CREATE TABLE \"a private word\" (id text)");

    let usage = format!("{:?}", logs.read());

    assert!(
        usage.contains("claude-a") && usage.contains("other"),
        "{usage}"
    );

    for private in ["private", "ses_1", "msg_1", "anthropic"] {
        assert!(!usage.contains(private), "{usage}");
    }
}

#[test]
fn a_database_that_last_changed_before_the_days_is_not_opened_and_one_too_large_is_unread() {
    let mut logs = Logs::new("opencode-old");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));

    logs.limits.file_bytes = 16;
    assert_eq!(logs.read().unread_databases, 1);

    logs.limits = Limits::default();
    logs.old.push("opencode.db");
    // Still open, with its log beside it: Windows may not have noted the last write yet, so there it is read.
    assert_eq!(logs.read().rows.len(), usize::from(cfg!(windows)));

    drop(database);
    assert_eq!(logs.read(), Usage::default());
}

#[test]
fn a_reading_of_a_database_that_is_stopped_gives_no_rows() {
    let mut logs = Logs::new("opencode-stopped");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));
    assert_eq!(
        logs.try_read(&AtomicBool::new(true)),
        Err(Stopped::Cancelled)
    );
    logs.limits.time = Duration::ZERO;
    assert_eq!(
        logs.try_read(&AtomicBool::new(false)),
        Err(Stopped::OutOfTime)
    );
}

#[cfg(unix)]
#[test]
fn a_link_by_the_name_of_a_database_is_not_followed() {
    use std::os::unix::fs::symlink;

    let logs = Logs::new("opencode-link");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));
    symlink("opencode.db", logs.at("opencode/opencode-same.db")).unwrap();
    assert_eq!(logs.row().answers, 1);

    logs.text("private/notes.db", SAID);
    symlink(
        logs.at("private/notes.db"),
        logs.at("opencode/opencode-link.db"),
    )
    .unwrap();
    assert_eq!(logs.read().unread_databases, 1);
}

#[cfg(unix)]
#[test]
fn a_folder_of_opencode_that_cannot_be_looked_into_is_an_unread_database() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    // Nothing is there, so nothing was used.
    assert_eq!(Logs::new("opencode-none").read(), Usage::default());

    // It leads to itself: neither missing nor to be resolved.
    let logs = Logs::new("opencode-circle");

    symlink("opencode", logs.at("opencode")).unwrap();
    assert_eq!(logs.read().unread_databases, 1);

    // SAFETY: geteuid has no preconditions. Root lists every folder, so there is nothing to count.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }

    for closed in ["opencode", "opencode/storage"] {
        let logs = Logs::new("opencode-closed");
        let folder = logs.at(closed);

        std::fs::create_dir_all(&folder).unwrap();
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(logs.read().unread_databases, 1, "{closed}");
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn a_link_to_message_files_is_unread_unless_they_are_read_where_it_leads() {
    use std::os::unix::fs::symlink;

    let logs = Logs::new("opencode-moved");
    let message = said_before(5).to_string();
    let link = |to: &str, from: &str| symlink(logs.at(to), logs.at(from)).unwrap();
    let unread = || {
        let usage = logs.read();

        (usage.unread_files, usage.rows.len())
    };

    // In OpenCode's own folder, and still where nothing is searched.
    logs.text("opencode/saved/message/ses_1/msg_1.json", &message);
    link("opencode/saved", "opencode/storage");
    assert_eq!(unread(), (1, 0));

    std::fs::remove_file(logs.at("opencode/storage")).unwrap();
    std::fs::create_dir(logs.at("opencode/storage")).unwrap();
    link("opencode/saved/message", "opencode/storage/message");
    assert_eq!(unread(), (1, 0));

    std::fs::remove_file(logs.at("opencode/storage/message")).unwrap();
    std::fs::create_dir(logs.at("opencode/storage/message")).unwrap();
    link(
        "opencode/saved/message/ses_1",
        "opencode/storage/message/ses_1",
    );
    assert_eq!(unread(), (1, 0));

    // One that leads to files that are read is no loss, and neither is one that leads nowhere.
    std::fs::remove_file(logs.at("opencode/storage/message/ses_1")).unwrap();
    logs.text("opencode/storage/message/ses_2/msg_2.json", &message);
    link(
        "opencode/storage/message/ses_2",
        "opencode/storage/message/ses_1",
    );
    link("opencode/nowhere", "opencode/storage/session");
    assert_eq!(unread(), (0, 1));
}

#[test]
fn a_folder_of_opencode_that_is_named_twice_is_read_once() {
    let logs = Logs::new("opencode-twice");
    let twice = Folders {
        opencode: vec![logs.at("opencode"), logs.at("opencode")],
        ..Folders::default()
    };
    let stop = Stop {
        cancel: &AtomicBool::new(false),
        until: None,
    };

    logs.text("opencode/storage/message/ses_1/msg_1.json", "{}");
    assert_eq!(reading::find(&twice, 10, &stop).unwrap().files.len(), 1);
}

#[test]
fn an_answer_has_one_check_code_whether_its_first_session_is_there_or_only_a_fork_of_it() {
    let logs = Logs::new("opencode-check");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_1", "ses_1", "assistant", NOON, &said(NOON, 5));

    let alone = logs.row().check;

    database.session_of("ses_2", None, Some("ses_1"), NOON + HOUR);
    database.message("msg_a_0", "ses_2", "assistant", NOON, &said(NOON, 5));
    assert_eq!(logs.row().check, alone);

    database.run(
        "DELETE FROM session_message WHERE session_id = 'ses_1'; DELETE FROM session_v2 WHERE id = 'ses_1';",
    );
    assert_eq!(logs.row().check, alone);

    // The same counts in another session are another answer.
    database.run("DELETE FROM session_message; DELETE FROM session_v2;");
    database.session("ses_3");
    database.message("msg_3", "ses_3", "assistant", NOON, &said(NOON, 5));
    assert_ne!(logs.row().check, alone);
}

/// Names the database for [`the_program_that_writes`], which is a test only so that it can be started.
const WRITES_TO: &str = "NEORE_TEST_WRITES_TO";

/// What OpenCode does, without a pause: two answers in one commit, and the log emptied every few of them. It ends with its input, and says how often it wrote.
#[test]
fn the_program_that_writes() {
    let Some(path) = std::env::var_os(WRITES_TO) else {
        return;
    };
    let database = Database::at(path.as_ref());
    let is_over = AtomicBool::new(false);
    let mut written = 0_u64;

    std::thread::scope(|scope| {
        scope.spawn(|| {
            let _ = std::io::stdin().read_line(&mut String::new());

            is_over.store(true, Ordering::Relaxed);
        });

        while !is_over.load(Ordering::Relaxed) {
            written += 1;
            // Each of these fails at once when another program holds a lock.
            database.run("BEGIN IMMEDIATE");

            for half in ["a", "b"] {
                let id = format!("msg_{written}{half}");
                let data = said(NOON + written as i64, 1);

                database.message(&id, "ses_1", "assistant", NOON, &data);
            }

            database.run("COMMIT");

            if written.is_multiple_of(20) {
                let checkpoint = "PRAGMA wal_checkpoint(TRUNCATE)";
                let busy: i64 = database
                    .0
                    .query_row(checkpoint, [], |row| row.get(0))
                    .unwrap();

                assert_eq!(busy, 0);
            }

            std::thread::sleep(Duration::from_millis(1));
        }
    });

    println!("written: {written}");
}

/// OpenCode, another program, never waits for a reading and never fails for one. And a reading never sees half of what it wrote.
#[test]
fn rule_27_it_is_read_whole_while_another_program_writes_and_empties_its_log() {
    use std::process::{Command, Stdio};

    let logs = Logs::new("rule27");
    let database = Database::new(&logs);

    database.session("ses_1");
    database.message("msg_first", "ses_1", "assistant", NOON, &said(NOON, 1));
    drop(database);

    let writer = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "token_usage::tests::opencode::the_program_that_writes",
            "--nocapture",
        ])
        .env(WRITES_TO, logs.at("opencode/opencode.db"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut seen = Vec::new();
    let begun = Instant::now();

    // A slow machine sees fewer states. One that is newer than the first is enough, and is waited for longer.
    while (seen.len() < 40 && begun.elapsed() < Duration::from_secs(10))
        || (seen.first() == seen.last() && begun.elapsed() < Duration::from_secs(60))
    {
        match logs.try_read(&AtomicBool::new(false)) {
            Ok(usage) => {
                assert_eq!((usage.unread_files, usage.unread_lines), (0, 0));
                seen.push(usage.rows[0].tokens.output);
            }
            // Seen never whole in several tries, and nothing told.
            Err(stopped) => assert_eq!(stopped, Stopped::Busy),
        }
    }

    let written = writer.wait_with_output().unwrap();
    let said = String::from_utf8(written.stdout).unwrap();

    assert!(written.status.success(), "{said}");
    assert!(seen.iter().all(|output| output % 2 == 1), "{seen:?}");
    assert!(seen.is_sorted() && seen.first() < seen.last(), "{seen:?}");

    // And what was written last is there.
    let (_, written) = said.split_once("written: ").unwrap();
    let written: u64 = written.lines().next().unwrap().parse().unwrap();

    assert_eq!(logs.row().tokens.output, 1 + 2 * written);
}

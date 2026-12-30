//! The queries on OpenCode's database. Each selects the columns and the fields of a JSON column that are counted, in SQL: no text of a message comes out of it.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::Path;

use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, Row};

use super::super::merge::{id, Id};
use super::super::walk::{self, LogFile};
use super::super::Context;
use super::snapshot::{log_path, Failed, Sizes, Snapshot};
use super::{vfs, Fields, Found, Kept, Session};

/// OpenCode wrote to the database on every one of these tries. The next report asks again.
const TRIES: usize = 6;

/// A database holds what was said as well, and only the pages with an answer of the days are read. So it may be larger than a log.
const LARGER: u64 = 16;

/// The names of [`Fields`], and where the JSON of a row has each.
type Paths = [(&'static str, &'static str)];

const OF_SESSION_MESSAGE: &Paths = &[
    ("provider", "$.model.providerID"),
    ("model", "$.model.id"),
    ("completed", "$.time.completed"),
    ("finish", "$.finish"),
];
const OF_MESSAGE: &Paths = &[
    ("provider", "$.providerID"),
    ("model", "$.modelID"),
    ("completed", "$.time.completed"),
    ("finish", "$.finish"),
];
/// The same in every form, and all an event has.
const COUNTS: &Paths = &[
    ("input", "$.tokens.input"),
    ("output", "$.tokens.output"),
    ("reasoning", "$.tokens.reasoning"),
    ("read", "$.tokens.cache.read"),
    ("written", "$.tokens.cache.write"),
    ("total", "$.tokens.total"),
];

/// What the answers from `from` to `to` say, if the database can be read.
pub(super) fn read(
    file: &LogFile,
    (from, to): (i64, i64),
    context: &Context,
) -> Result<Found, Failed> {
    let open = |path: &Path| file.open_beside(path);

    if is_old(file, from, context) {
        return Ok(Found::default());
    }

    let sizes = Sizes {
        database: context.limits.file_bytes.saturating_mul(LARGER),
        log: context.limits.file_bytes,
    };

    for _ in 0..TRIES {
        context.stop.check()?;

        let Some(snapshot) = Snapshot::take(&file.path, &open, sizes, context.stop)? else {
            return Ok(Found::default());
        };
        let found = vfs::connect(&snapshot, context.stop).and_then(|connected| {
            Reader {
                connection: &connected.connection,
                context,
                days: (from, to),
            }
            .all()
        });

        // A page that was half of another moment may look like any fault.
        context.stop.check()?;

        if snapshot.is_whole(&open, context.stop)? {
            return found;
        }
    }

    Err(Failed::Changed)
}

/// Whether neither the database nor its log was written to since `from`, as [`walk::open`] tells it of a log.
fn is_old(file: &LogFile, from: i64, context: &Context) -> bool {
    let changed = |path: &Path| match file.open_beside(path) {
        Ok(handle) => (context.changed_at)(file, &handle).map(Some),
        Err(error) if error.kind() == ErrorKind::NotFound => Some(None),
        Err(_) => None,
    };

    match (changed(&file.path), changed(&log_path(&file.path))) {
        (Some(Some(database)), Some(log)) => is_before(database, log, from, walk::IS_NOTED_LATE),
        _ => false,
    }
}

/// Whether a database that last changed at `database`, with a log that did at `log` if there is one, holds nothing from `from` or later. While OpenCode is open
/// there is a log, and where times are noted late that of neither file says anything then.
fn is_before(database: i64, log: Option<i64>, from: i64, is_noted_late: bool) -> bool {
    match log {
        Some(_) if is_noted_late => false,
        log => walk::is_before(database.max(log.unwrap_or(i64::MIN)), from, is_noted_late),
    }
}

struct Reader<'a> {
    connection: &'a Connection,
    context: &'a Context<'a>,
    days: (i64, i64),
}

/// Any fault of SQLite. Its message may hold a name or a piece of the schema, so it is dropped here.
impl From<rusqlite::Error> for Failed {
    fn from(_: rusqlite::Error) -> Failed {
        Failed::Unreadable
    }
}

impl Reader<'_> {
    fn all(&self) -> Result<Found, Failed> {
        let tables = self.tables()?;
        let mut found = Found::default();

        if tables.is_empty() {
            return Ok(found);
        }

        let has = |table: &str| tables.contains(table);

        // A newer form beside the ones known here: those may have stayed as they were when it came.
        if tables.iter().any(|table| is_newer(table)) {
            return Err(Failed::Unreadable);
        }

        for table in ["session_v2", "session"]
            .into_iter()
            .filter(|table| has(table))
        {
            self.sessions(table, &mut found)?;
        }

        let messages = [
            (
                "message",
                Kept::Message,
                format!(
                    "SELECT id, session_id, time_created, {}, NULL FROM message
                     WHERE id IN (SELECT id FROM message WHERE time_created >= ?1 AND time_created < ?2)
                     AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') = 'assistant' ELSE 1 END",
                    fields("data", &[OF_MESSAGE, COUNTS])
                ),
            ),
            (
                "session_message",
                Kept::SessionMessage,
                format!(
                    "SELECT id, session_id, time_created, {}, type FROM session_message
                     WHERE time_created >= ?1 AND time_created < ?2 AND type IN ('assistant', 'compaction')",
                    fields("data", &[OF_SESSION_MESSAGE, COUNTS])
                ),
            ),
        ];
        let mut is_known = false;

        for (table, kept, query) in messages {
            if has(table) {
                is_known = true;
                self.answers(&query, kept, &mut found)?;
            }
        }

        if !is_known || !(has("session") || has("session_v2")) {
            return Err(Failed::Unreadable);
        }

        // Requests beside the chat (its title, a tool that asks a model) are told of in the log of events alone. A compaction is a message as well.
        if has("session_v2") && has("event") && self.has_column("event", "created")? {
            let query = format!(
                "SELECT e.id, e.aggregate_id, e.created, {}, NULL FROM session_v2 s CROSS JOIN event e
                 WHERE e.aggregate_id = s.id AND e.type >= 'session.usage.recorded.' AND e.type < 'session.usage.recorded/'
                 AND e.created >= ?1 AND e.created < ?2
                 AND CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.source') <> 'compaction' ELSE 1 END",
                fields("e.data", &[COUNTS])
            );

            self.answers(&query, Kept::Event, &mut found)?;
        }

        Ok(found)
    }

    fn tables(&self) -> Result<HashSet<String>, Failed> {
        let mut names = self.connection.prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        )?;
        let names = names.query_map([], |row| row.get(0))?;

        Ok(names.collect::<Result<_, _>>()?)
    }

    fn has_column(&self, table: &str, column: &str) -> Result<bool, Failed> {
        Ok(self.connection.query_row(
            "SELECT count(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2",
            params![table, column],
            |row| row.get(0),
        )?)
    }

    fn sessions(&self, table: &str, found: &mut Found) -> Result<(), Failed> {
        let fork = if self.has_column(table, "fork_session_id")? {
            "fork_session_id"
        } else {
            "NULL"
        };
        let mut sessions = self.connection.prepare(&format!(
            "SELECT id, parent_id, {fork}, time_created FROM {table}"
        ))?;
        let mut rows = sessions.query([])?;

        while let Some(row) = rows.next()? {
            let Some(own) = hashed(row, 0)? else {
                continue;
            };

            found.sessions.entry(own).or_insert(Session {
                parent: hashed(row, 1)?,
                forked_from: hashed(row, 2)?,
                made: row.get_ref(3)?.as_i64().unwrap_or(i64::MIN),
            });
        }

        Ok(())
    }

    /// Takes what `query` finds: an id, a session, a time, the fields and the type of a message.
    fn answers(&self, query: &str, kept: Kept, found: &mut Found) -> Result<(), Failed> {
        let mut answers = self.connection.prepare(query)?;
        let mut rows = answers.query(params![self.days.0, self.days.1])?;

        while let Some(row) = rows.next()? {
            self.context.stop.check()?;

            let (own, session) = (hashed(row, 0)?, hashed(row, 1)?);
            let time = row.get_ref(2)?.as_i64().ok();
            let fields: Option<Fields> = match row.get_ref(3)? {
                ValueRef::Text(json) => serde_json::from_slice(json).ok(),
                _ => None,
            };
            let is_compaction = matches!(row.get_ref(4)?, ValueRef::Text(b"compaction"));
            let answer = own.zip(session).zip(time).zip(fields).ok_or(());
            let taken = answer.and_then(|(((own, session), time), fields)| {
                fields.answer(
                    own,
                    session,
                    time,
                    if is_compaction {
                        Kept::Compaction
                    } else {
                        kept
                    },
                    self.context,
                )
            });

            match taken {
                Ok(answer) => found.answers.extend(answer),
                Err(()) => found.unread += 1,
            }
        }

        Ok(())
    }
}

/// The fields of a column as one JSON object, `NULL` when it holds no JSON.
fn fields(column: &str, paths: &[&Paths]) -> String {
    let fields: Vec<_> = paths
        .concat()
        .iter()
        .map(|(name, path)| format!("'{name}', json_extract({column}, '{path}')"))
        .collect();

    format!(
        "CASE WHEN json_valid({column}) THEN json_object({}) END",
        fields.join(", ")
    )
}

/// `session_v3`, `session_message_v2`: OpenCode names the tables of a new form so, and leaves the old ones.
fn is_newer(table: &str) -> bool {
    table != "session_v2"
        && ["session_v", "session_message_v", "message_v"]
            .iter()
            .filter_map(|name| table.strip_prefix(name))
            .any(|version| version.starts_with(|first: char| first.is_ascii_digit()))
}

/// The digest of the id in a column.
fn hashed(row: &Row, column: usize) -> Result<Option<Id>, Failed> {
    Ok(match row.get_ref(column)? {
        ValueRef::Text(text) if !text.is_empty() => Some(id(&[text])),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::super::super::clock::DAY;
    use super::*;

    #[test]
    fn a_database_with_a_log_is_never_old_where_the_time_of_a_change_is_noted_late() {
        let from = 100 * DAY;
        let long_ago = from - 30 * DAY;

        assert!(is_before(long_ago, None, from, false));
        assert!(is_before(long_ago, Some(long_ago), from, false));
        assert!(!is_before(long_ago, Some(from), from, false));

        assert!(is_before(long_ago, None, from, true));
        assert!(!is_before(long_ago, Some(long_ago), from, true));
    }
}

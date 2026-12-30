//! The queries on OpenCode's database. Each selects the columns and the fields of a JSON column that are counted, in SQL: no text of a message comes out of it.

use std::collections::HashSet;
use std::path::Path;

use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, Row};

use super::super::merge::{id, Id};
use super::super::walk::{self, LogFile};
use super::super::Context;
use super::snapshot::{Failed, Sizes, Snapshot};
use super::{Fields, Found, Kept, Session};

/// OpenCode wrote to the database on every one of these tries. The next report asks again.
const TRIES: usize = 6;

/// A database holds what was said as well, and only the pages with an answer of the days are read. So it may be larger than a log.
const LARGER: u64 = 16;

/// What a message has to say, in the order of [`Fields`].
const OF_SESSION_MESSAGE: &str = "'$.model.providerID', '$.model.id', '$.time.completed', '$.finish', \
    '$.tokens.input', '$.tokens.output', '$.tokens.reasoning', '$.tokens.cache.read', '$.tokens.cache.write', '$.tokens.total'";
const OF_MESSAGE: &str = "'$.providerID', '$.modelID', '$.time.completed', '$.finish', \
    '$.tokens.input', '$.tokens.output', '$.tokens.reasoning', '$.tokens.cache.read', '$.tokens.cache.write', '$.tokens.total'";
/// An event names no model.
const OF_EVENT: &str = "'$.none', '$.none', '$.none', '$.none', \
    '$.tokens.input', '$.tokens.output', '$.tokens.reasoning', '$.tokens.cache.read', '$.tokens.cache.write', '$.tokens.total'";

/// What the answers from `from` to `to` say, if the database can be read. `Ok(None)`: nothing in it is from `from` or later.
pub(super) fn read(
    file: &LogFile,
    (from, to): (i64, i64),
    context: &Context,
) -> Result<Option<Found>, Failed> {
    let open = |path: &Path| file.open_beside(path);

    if is_old(file, from, context) {
        return Ok(None);
    }

    let sizes = Sizes {
        database: context.limits.file_bytes.saturating_mul(LARGER),
        log: context.limits.file_bytes,
    };

    for _ in 0..TRIES {
        context.stop.check()?;

        let Some(snapshot) = Snapshot::take(&file.path, &open, sizes, context.stop)? else {
            return Ok(Some(Found::default()));
        };
        let found = snapshot.connect(context.stop).and_then(|connected| {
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
            return found.map(Some);
        }
    }

    Err(Failed::Changed)
}

/// Whether neither the database nor its log was written to since `from`, as [`walk::open`] tells it of a log.
fn is_old(file: &LogFile, from: i64, context: &Context) -> bool {
    let changed = |path: &Path| match file.open_beside(path) {
        Ok(handle) => (context.changed_at)(file, &handle).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
    };
    let (Some(Some(database)), Some(log)) = (
        changed(&file.path),
        changed(&super::snapshot::log_path(&file.path)),
    ) else {
        return false;
    };

    walk::is_before(database.max(log.unwrap_or(i64::MIN)), from)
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
            // The old form first: what was carried over from it has lost a field ([`Fields::tokens`]).
            (
                "message",
                Kept::Message,
                format!(
                    "SELECT id, session_id, time_created, {}, NULL FROM message
                     WHERE id IN (SELECT id FROM message WHERE time_created >= ?1 AND time_created < ?2)
                     AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') = 'assistant' ELSE 1 END",
                    fields(OF_MESSAGE)
                ),
            ),
            (
                "session_message",
                Kept::SessionMessage,
                format!(
                    "SELECT id, session_id, time_created, {}, type FROM session_message
                     WHERE time_created >= ?1 AND time_created < ?2 AND type IN ('assistant', 'compaction')",
                    fields(OF_SESSION_MESSAGE)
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
                fields(OF_EVENT).replace("(data", "(e.data")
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

/// The fields of the column `data` as one JSON list, `NULL` when it holds no JSON.
fn fields(paths: &str) -> String {
    format!("CASE WHEN json_valid(data) THEN json_extract(data, {paths}) END")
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

//! The snapshot alone, with a second connection that writes as OpenCode does.

use std::ffi::OsString;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use rusqlite::functions::FunctionFlags;
use rusqlite::Connection;

use super::super::vfs::{connect, Connected};
use super::*;
use crate::test_dir::TestDir;

struct Written {
    dir: TestDir,
    writer: Connection,
}

/// A database of two tables with a row on nearly every page and one with a single row, all of it in the log.
fn written(name: &str) -> Written {
    let dir = TestDir::new(&format!("snapshot-{name}")).canonical();
    let writer = Connection::open(dir.join("opencode.db")).unwrap();

    writer
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA busy_timeout = 0;
             CREATE TABLE a (id INTEGER PRIMARY KEY, n INTEGER, filler BLOB); CREATE TABLE b (n INTEGER);
             WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 50) INSERT INTO a SELECT x, 1, zeroblob(3000) FROM c;
             CREATE TABLE c (n INTEGER, filler BLOB); INSERT INTO c SELECT 1, filler FROM a; INSERT INTO b VALUES (1);",
        )
        .unwrap();

    Written { dir, writer }
}

const SIZES: Sizes = Sizes {
    database: 1 << 30,
    log: 1 << 30,
};

impl Written {
    fn path(&self) -> PathBuf {
        self.dir.join("opencode.db")
    }

    fn open(&self) -> impl Fn(&Path) -> io::Result<File> + '_ {
        |path| crate::fs::open_shared(&[self.dir.to_path_buf()], path)
    }

    fn take(&self, stop: &Stop) -> Snapshot {
        Snapshot::take(&self.path(), &self.open(), SIZES, stop)
            .unwrap()
            .unwrap()
    }

    fn checkpoint(&self, kind: &str) {
        let busy: i64 = self
            .writer
            .query_row(&format!("PRAGMA wal_checkpoint({kind})"), [], |row| {
                row.get(0)
            })
            .unwrap();

        assert_eq!(busy, 0, "a reader held a lock");
    }

    /// The name, the bytes and the time of the last change of every file. Windows notes that time late, so there a write of the writer's own from before may still
    /// move it, and it is left out.
    fn files(&self) -> Vec<(OsString, Vec<u8>, Option<SystemTime>)> {
        let mut files: Vec<_> = std::fs::read_dir(&self.dir)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();

                (
                    entry.file_name(),
                    std::fs::read(entry.path()).unwrap_or_default(),
                    cfg!(unix).then(|| entry.metadata().unwrap().modified().unwrap()),
                )
            })
            .collect();

        files.sort();
        files
    }
}

fn sum(connected: &Connected, table: &str) -> i64 {
    connected
        .connection
        .query_row(&format!("SELECT sum(n) FROM {table}"), [], |row| row.get(0))
        .unwrap()
}

fn going<'a>(cancel: &'a AtomicBool) -> Stop<'a> {
    Stop {
        cancel,
        until: None,
    }
}

#[test]
fn it_sees_the_last_commit_and_leaves_every_file_as_it_was() {
    let never = AtomicBool::new(false);
    let stop = going(&never);
    let written = written("commit");

    for is_in_log in [true, false] {
        if !is_in_log {
            written.checkpoint("TRUNCATE");
        }

        // A change that is not committed, which SQLite has written to the log already.
        written
            .writer
            .execute_batch("PRAGMA cache_size = 1; UPDATE a SET n = 1; UPDATE b SET n = 2; BEGIN; UPDATE a SET n = 100;")
            .unwrap();

        let before = written.files();
        let snapshot = written.take(&stop);
        let connected = connect(&snapshot, &stop).unwrap();

        assert_eq!((sum(&connected, "a"), sum(&connected, "b")), (50, 2));

        // Nothing can be written, and no other file made.
        for refused in [
            "INSERT INTO b VALUES (3)",
            "PRAGMA query_only = OFF; INSERT INTO b VALUES (3)",
            "ATTACH 'other.db' AS other; CREATE TABLE other.c (n)",
            "PRAGMA journal_mode = WAL; PRAGMA query_only = OFF; CREATE TABLE c (n)",
            "VACUUM INTO 'copy.db'",
        ] {
            assert!(
                connected.connection.execute_batch(refused).is_err(),
                "{refused}"
            );
        }

        drop(connected);
        assert_eq!(snapshot.is_whole(&written.open(), &stop), Ok(true));

        for (now, before) in written.files().iter().zip(&before) {
            // Not the bytes: they are too many to print.
            assert_eq!((&now.0, now.2), (&before.0, before.2));
            assert!(now.1 == before.1, "{:?} has other contents", now.0);
        }

        assert_eq!(written.files().len(), before.len());
        written.writer.execute_batch("ROLLBACK").unwrap();
    }
}

#[test]
fn what_was_read_holds_until_a_checkpoint_changes_it() {
    let never = AtomicBool::new(false);
    let stop = going(&never);
    let written = written("holds");
    let write = |table: &str| {
        written
            .writer
            .execute(&format!("UPDATE {table} SET n = n + 1"), [])
            .unwrap()
    };
    // Reads the table `a` from the database itself, lets `then` happen, and asks.
    let holds = |then: &dyn Fn()| {
        written.checkpoint("TRUNCATE");
        write("b");

        let snapshot = written.take(&stop);
        let connected = connect(&snapshot, &stop).unwrap();

        sum(&connected, "a");
        then();
        drop(connected);
        snapshot.is_whole(&written.open(), &stop).unwrap()
    };

    assert!(holds(&|| ()));
    // Written to the log, and what was not read written to the database.
    assert!(holds(&|| {
        write("b");
    }));
    assert!(holds(&|| {
        write("b");
        written.checkpoint("PASSIVE");
    }));
    // What was read is another by now, or could be.
    assert!(!holds(&|| {
        write("a");
        written.checkpoint("PASSIVE");
    }));
    assert!(!holds(&|| {
        write("b");
        written.checkpoint("TRUNCATE");
        write("b");
    }));

    // A transaction was under way, and SQLite had written some of it to the log already. It ends while half of `a` is read.
    let ends = |end: &str| {
        written.checkpoint("TRUNCATE");
        written
            .writer
            .execute_batch(
                "PRAGMA cache_size = 1; UPDATE a SET n = 1; PRAGMA wal_checkpoint(TRUNCATE);
                 BEGIN; UPDATE a SET n = 100; UPDATE c SET n = 100;",
            )
            .unwrap();

        let snapshot = written.take(&stop);
        let connected = connect(&snapshot, &stop).unwrap();
        let first = sum(&connected, "a WHERE id <= 25");

        written.writer.execute_batch(end).unwrap();
        written.checkpoint("PASSIVE");

        let second = sum(&connected, "a WHERE id > 25");

        drop(connected);

        (
            first == second,
            snapshot.is_whole(&written.open(), &stop).unwrap(),
        )
    };

    assert_eq!(ends("COMMIT"), (false, false));
    assert_eq!(ends("ROLLBACK; UPDATE a SET n = 7"), (false, false));
    // Taken back, and nothing that was read is another.
    assert_eq!(ends("ROLLBACK; UPDATE b SET n = 7"), (true, true));
}

/// Windows notes the time of a write late, so it is not asked there.
#[cfg(unix)]
#[test]
fn a_page_that_is_newer_in_the_log_alone_was_read_right_while_the_database_is_not_written_to() {
    let never = AtomicBool::new(false);
    let stop = going(&never);
    let written = written("told");

    written.checkpoint("TRUNCATE");
    // Its last write was a while ago, so the time of another would differ.
    File::options()
        .write(true)
        .open(written.path())
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    written.writer.execute("UPDATE b SET n = 2", []).unwrap();

    let snapshot = written.take(&stop);
    let connected = connect(&snapshot, &stop).unwrap();

    assert_eq!(sum(&connected, "a"), 50);
    written.writer.execute("UPDATE a SET n = 5", []).unwrap();
    assert_eq!(snapshot.is_whole(&written.open(), &stop), Ok(true));
    written.checkpoint("PASSIVE");
    assert_eq!(snapshot.is_whole(&written.open(), &stop), Ok(false));
}

#[test]
fn a_database_whose_last_writer_is_gone_is_read_and_one_that_came_back_is_noticed() {
    let never = AtomicBool::new(false);
    let stop = going(&never);
    let Written { dir, writer } = written("gone");

    drop(writer);
    assert!(!dir.join("opencode.db-wal").exists());

    let open = |path: &Path| crate::fs::open_shared(&[dir.to_path_buf()], path);
    let path = dir.join("opencode.db");
    let snapshot = Snapshot::take(&path, &open, SIZES, &stop).unwrap().unwrap();
    let connected = connect(&snapshot, &stop).unwrap();

    assert_eq!(sum(&connected, "a"), 50);
    assert_eq!(snapshot.is_whole(&open, &stop), Ok(true));
    // SQLite would have made both to read it.
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

    let writer = Connection::open(&path).unwrap();

    writer.execute("UPDATE a SET n = 5", []).unwrap();
    drop(writer);
    assert_eq!(snapshot.is_whole(&open, &stop), Ok(false));
}

#[test]
fn a_frame_that_is_not_written_whole_ends_the_log() {
    let never = AtomicBool::new(false);
    let stop = going(&never);
    let written = written("torn");

    written.writer.execute("UPDATE b SET n = 7", []).unwrap();

    // The files as a crash would leave them: the last bytes of the last commit are missing, or wrong.
    let whole = std::fs::read(log_path(&written.path())).unwrap();
    let copy = TestDir::new("snapshot-torn-copy").canonical();
    let path = copy.join("opencode.db");
    let open = |path: &Path| crate::fs::open_shared(&[copy.to_path_buf()], path);
    let read = |log: &[u8]| {
        std::fs::copy(written.path(), &path).unwrap();
        std::fs::write(log_path(&path), log).unwrap();

        let snapshot = Snapshot::take(&path, &open, SIZES, &stop).unwrap().unwrap();
        let connected = connect(&snapshot, &stop).unwrap();

        sum(&connected, "b")
    };
    let mut wrong = whole.clone();

    *wrong.last_mut().unwrap() ^= 1;
    assert_eq!(read(&whole), 7);
    assert_eq!(read(&whole[..whole.len() - 1]), 1);
    assert_eq!(read(&wrong), 1);
}

#[test]
fn a_log_that_fails_to_be_read_is_not_taken_for_one_that_ends_there() {
    let never = AtomicBool::new(false);
    let stop = going(&never);
    let written = written("fails");
    // It is there, and refuses to be read.
    let refusing = || {
        File::options()
            .append(true)
            .open(log_path(&written.path()))
            .unwrap()
    };
    let open = |path: &Path| {
        if *path == log_path(&written.path()) {
            Ok(refusing())
        } else {
            written.open()(path)
        }
    };

    written.checkpoint("PASSIVE");
    // At its header.
    assert_eq!(
        Snapshot::take(&written.path(), &open, SIZES, &stop).err(),
        Some(Failed::Unreadable)
    );

    // At a frame.
    let mut log = written.take(&stop).log.unwrap();
    let mut buffer = vec![0; FRAME_HEADER + word(&log.header, 8) as usize];

    log.end.at = LOG_HEADER as u64;
    log.file = refusing();
    assert_eq!(log.next(&mut buffer, &stop).err(), Some(Failed::Unreadable));

    // And when it is asked whether all of it was seen whole.
    let snapshot = written.take(&stop);

    written.writer.execute("UPDATE b SET n = 2", []).unwrap();
    written.checkpoint("PASSIVE");
    assert_eq!(snapshot.is_whole(&open, &stop), Err(Failed::Unreadable));
}

#[test]
fn a_query_ends_soon_after_it_is_cancelled() {
    /// How many rows SQLite may still go through: it asks every so many steps, and a row takes several.
    const SOON: u64 = 10_000;

    let cancel = Arc::new(AtomicBool::new(false));
    let after = Arc::new(AtomicU64::new(0));
    let stop = going(&cancel);
    let written = written("cancel");
    let snapshot = written.take(&stop);
    let connected = connect(&snapshot, &stop).unwrap();
    let (flag, rows) = (Arc::clone(&cancel), Arc::clone(&after));

    // Cancels the query it is called in, and counts how long that goes on.
    connected
        .connection
        .create_scalar_function("cancel", 1, FunctionFlags::SQLITE_UTF8, move |call| {
            flag.store(true, Ordering::Relaxed);

            if rows.fetch_add(1, Ordering::Relaxed) > SOON {
                return Err(rusqlite::Error::InvalidQuery);
            }

            call.get::<i64>(0)
        })
        .unwrap();

    // It would never end by itself, and reads no page.
    let endless = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(cancel(x)) FROM c";
    let counted = connected
        .connection
        .query_row(endless, [], |row| row.get::<_, i64>(0));

    assert_eq!(
        counted.unwrap_err().sqlite_error_code(),
        Some(rusqlite::ErrorCode::OperationInterrupted)
    );
    assert!((1..=SOON).contains(&after.load(Ordering::Relaxed)));
}

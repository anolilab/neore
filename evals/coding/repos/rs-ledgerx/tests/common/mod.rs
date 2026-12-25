//! Helpers shared by the integration tests: a journal in a temporary folder and the program run on it.
#![allow(dead_code)]
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// A new folder under the system's temporary folder, named for this process and test.
pub fn temp_dir(label: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("ledgerx-{}-{label}-{n}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// Writes `text` as `journal.ledger` in a new folder and returns its path.
pub fn journal(label: &str, text: &str) -> PathBuf {
    let path = temp_dir(label).join("journal.ledger");
    fs::write(&path, text).unwrap();
    path
}

/// Runs the `ledgerx` binary with a clean environment (no `LEDGERX_*` variables) and the given arguments.
pub fn ledgerx(args: &[&str]) -> Output {
    ledgerx_env(args, &[])
}

pub fn ledgerx_env(args: &[&str], env: &[(&str, &str)]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_ledgerx"));
    command.args(args).env_clear();
    for (name, value) in env {
        command.env(name, value);
    }
    command.output().unwrap()
}

pub fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

pub fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

pub const HOUSEHOLD: &str = "\
account assets:bank
account assets:cash
account expenses:food
account expenses:rent
account income:salary
commodity USD

2026-01-02 * Employer | january pay   ; salary
    assets:bank        $3,200.00
    income:salary

2026-01-03 * Landlord | rent
    expenses:rent      $1,150.00
    assets:bank

2026-01-04 * Market | groceries   ; food
    expenses:food      $82.40
    assets:cash

2026-01-11 Cafe Lune | lunch   ; food
    expenses:food      $14.60
    assets:cash

2026-02-02 * Employer | february pay   ; salary
    assets:bank        $3,200.00
    income:salary

2026-02-03 * Landlord | rent
    expenses:rent      $1,150.00
    assets:bank
";

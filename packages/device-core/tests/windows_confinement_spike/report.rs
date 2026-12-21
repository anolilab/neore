//! What the spike writes down: one `FACT` line per measurement on standard output (what a CI log shows), and the same facts
//! as `report.jsonl` and a Markdown `report.md` in the report folder, which the workflow uploads and adds to the job summary.
//! Nothing here judges a run: a row says what was expected, what was observed, and whether they agree.

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;

#[derive(Clone, Serialize)]
pub struct Fact {
    pub runner: String,
    pub tier: String,
    pub probe: String,
    pub command: String,
    pub expected: String,
    pub observed: String,
    /// `match`, `differs`, or `info` when nothing was expected.
    pub verdict: &'static str,
}

static FACTS: Mutex<Vec<Fact>> = Mutex::new(Vec::new());

pub fn runner() -> String {
    std::env::var("SPIKE_RUNNER").unwrap_or_else(|_| "local".into())
}

pub fn dir() -> PathBuf {
    std::env::var_os("SPIKE_REPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("neore-spike-report"))
}

fn short(text: &str, limit: usize) -> String {
    let flat = text.replace(['\r', '\n', '\t'], " ");

    if flat.chars().count() <= limit {
        flat
    } else {
        format!("{}…", flat.chars().take(limit).collect::<String>())
    }
}

/// Records one fact. `expected` empty means the probe only reports.
pub fn fact(tier: &str, probe: &str, command: &str, expected: &str, observed: &str) {
    let verdict = if expected.is_empty() {
        "info"
    } else if observed.starts_with(expected)
        || (expected == "blocked"
            && (observed.starts_with("denied") || observed.starts_with("timeout")))
    {
        "match"
    } else {
        "differs"
    };
    let row = Fact {
        runner: runner(),
        tier: tier.into(),
        probe: probe.into(),
        command: short(command, 300),
        expected: expected.into(),
        observed: short(observed, 1500),
        verdict,
    };

    println!(
        "FACT {}",
        serde_json::to_string(&row).unwrap_or_else(|_| "{}".into())
    );

    append(&row);

    FACTS.lock().unwrap().push(row);
}

/// Writes the fact to `report.jsonl` at once: a probe that takes the process down still leaves everything before it.
fn append(row: &Fact) {
    use std::io::Write;

    let folder = dir();
    let _ = std::fs::create_dir_all(&folder);

    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(folder.join("report.jsonl"))
    {
        let _ = writeln!(file, "{}", serde_json::to_string(row).unwrap_or_default());
    }
}

/// How many sections failed outright (a panic in the harness): the one thing that fails the job.
pub fn harness_failures() -> usize {
    FACTS
        .lock()
        .unwrap()
        .iter()
        .filter(|row| row.tier == "harness")
        .count()
}

/// A block of text kept whole (a command's output, a table), under a title; it appears in the Markdown report verbatim.
static BLOCKS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

pub fn block(title: &str, body: &str) {
    println!("BLOCK-BEGIN {title}\n{body}\nBLOCK-END {title}");

    BLOCKS.lock().unwrap().push((title.into(), body.into()));
}

/// Writes `report.jsonl` and `report.md`.
pub fn write_files() {
    let folder = dir();
    let _ = std::fs::create_dir_all(&folder);
    let facts = FACTS.lock().unwrap().clone();
    let mut markdown = format!(
        "# Windows confinement spike: {}\n\n| tier | probe | command | expected | observed | verdict |\n|---|---|---|---|---|---|\n",
        runner()
    );

    for row in &facts {
        let cell = |text: &str| text.replace('|', "\\|");
        let _ = writeln!(
            markdown,
            "| {} | {} | `{}` | {} | {} | {} |",
            row.tier,
            cell(&row.probe),
            cell(&row.command),
            cell(&row.expected),
            cell(&row.observed),
            row.verdict
        );
    }

    for (title, body) in BLOCKS.lock().unwrap().iter() {
        let _ = write!(markdown, "\n## {title}\n\n```text\n{body}\n```\n");
    }

    let _ = std::fs::write(folder.join("report.md"), markdown);
}

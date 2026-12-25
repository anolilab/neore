//! The accuracy gate: `extract_document` over every file of `test/corpus/`, compared with what
//! the file is expected to give. It fails when the text drops below the expected similarity, when
//! a phrase that must be there is missing (or one that must not be is present), or when the page
//! or table count moves. See README.md, "Accuracy corpus".
//!
//! Each case `<name>.<ext>` has `<name>.expected.json` (what a person decided) and
//! `<name>.expected.md` (what the parser gave when that was last reviewed). To re-record the
//! second after a deliberate change, run `UPDATE_CORPUS=1 cargo test accuracy`, then review the
//! diff before committing it.

use std::{fmt::Write as _, fs, path::PathBuf};

use serde::Deserialize;

use crate::{
    ContentFormat, ExtractFailure, ExtractResponse, extract_document,
    shape::{DOCX, PPTX},
    test_fixtures::block_on,
};

const PDF: &str = "application/pdf";
const XLSX: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/// `(file, MIME type)`, in the order of the table the run prints.
const CASES: &[(&str, &str)] = &[
    ("pdf-two-columns.pdf", PDF),
    ("pdf-running-headers.pdf", PDF),
    ("pdf-table-across-pages.pdf", PDF),
    ("pdf-scanned.pdf", PDF),
    ("docx-footnote-comment.docx", DOCX),
    ("xlsx-two-sheets.xlsx", XLSX),
    ("pptx-notes.pptx", PPTX),
    ("csv-utf8.csv", "text/csv"),
    ("csv-cp1252-german.csv", "text/csv"),
    ("csv-utf16.csv", "text/csv"),
    ("csv-shift-jis.csv", "text/csv"),
    ("epub-two-chapters.epub", "application/epub+zip"),
    ("html-table.html", "text/html"),
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expectation {
    #[serde(default)]
    must_contain: Vec<String>,
    #[serde(default)]
    must_not_contain: Vec<String>,
    min_similarity: f64,
    /// The number of pages the Markdown response lists.
    pages: Option<usize>,
    tables: Option<usize>,
    /// The extraction is refused with this reason (`no_text`, ...) instead of giving text.
    failure: Option<String>,
    /// With `failure: "no_text"`: whether the refusal says the PDF is a scan.
    scanned: Option<bool>,
    /// Why the expectation is what it is; read by people, not by the test.
    #[allow(dead_code)]
    note: Option<String>,
}

fn corpus(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/corpus")
        .join(name)
}

fn run(file: &str, mime: &str, format: ContentFormat) -> Result<ExtractResponse, ExtractFailure> {
    let body = fs::read(corpus(file)).unwrap_or_else(|error| panic!("{file}: {error}"));

    block_on(extract_document(body, mime.to_owned(), format))
}

/// The text of a response, the way the Markdown expectation file holds it: a paged document's
/// pages in order, each under a marker line, since the page number travels beside the text.
fn text_of(response: &ExtractResponse) -> String {
    let Some(pages) = &response.pages else {
        return response.content.clone();
    };

    pages.iter().fold(String::new(), |mut out, page| {
        let _ = write!(
            out,
            "<!-- page {} -->\n{}\n\n",
            page.page_number, page.content
        );
        out
    })
}

fn failure_reason(failure: &ExtractFailure) -> (String, bool) {
    let body = serde_json::to_value(failure.body()).unwrap();

    (
        body["reason"].as_str().unwrap_or("").to_owned(),
        body["scanned"].as_bool().unwrap_or(false),
    )
}

/// Whitespace runs become one space, so a re-wrapped line is not a regression.
fn normalise(text: &str) -> Vec<char> {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .collect()
}

/// `1 - distance / longer length`, by the Levenshtein distance over characters: 1.0 is identical.
fn similarity(a: &[char], b: &[char]) -> f64 {
    let longest = a.len().max(b.len());

    if longest == 0 {
        return 1.0;
    }

    let mut previous: Vec<usize> = (0..=b.len()).collect();

    for (i, &x) in a.iter().enumerate() {
        let mut current = vec![i + 1];

        for (j, &y) in b.iter().enumerate() {
            let substitution = previous[j] + usize::from(x != y);

            current.push(substitution.min(previous[j + 1] + 1).min(current[j] + 1));
        }

        previous = current;
    }

    1.0 - previous[b.len()] as f64 / longest as f64
}

struct Row {
    case: &'static str,
    similarity: f64,
    pages: String,
    tables: String,
    problems: Vec<String>,
}

fn check(file: &'static str, mime: &str, update: bool) -> Row {
    let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
    let expectation_path = corpus(&format!("{stem}.expected.json"));
    let expected_path = corpus(&format!("{stem}.expected.md"));
    let expectation: Expectation = serde_json::from_str(
        &fs::read_to_string(&expectation_path)
            .unwrap_or_else(|error| panic!("{}: {error}", expectation_path.display())),
    )
    .unwrap_or_else(|error| panic!("{}: {error}", expectation_path.display()));
    let mut row = Row {
        case: file,
        similarity: 1.0,
        pages: "-".to_owned(),
        tables: "-".to_owned(),
        problems: Vec::new(),
    };

    let markdown = run(file, mime, ContentFormat::Markdown);
    let plain = run(file, mime, ContentFormat::Plain);

    if let Some(reason) = &expectation.failure {
        for result in [&markdown, &plain] {
            match result {
                Err(failure) => {
                    let (got, scanned) = failure_reason(failure);

                    if &got != reason {
                        row.problems
                            .push(format!("refused with `{got}`, expected `{reason}`"));
                    }

                    if let Some(want) = expectation.scanned
                        && want != scanned
                    {
                        row.problems
                            .push(format!("scanned is {scanned}, expected {want}"));
                    }
                }
                Ok(_) => row
                    .problems
                    .push(format!("extracted text, expected a `{reason}` refusal")),
            }
        }

        return row;
    }

    let (markdown, plain) = match (markdown, plain) {
        (Ok(markdown), Ok(plain)) => (markdown, plain),
        (markdown, plain) => {
            for (format, result) in [("markdown", markdown), ("plain", plain)] {
                if let Err(failure) = result {
                    row.problems
                        .push(format!("{format} run failed: {failure:?}"));
                }
            }

            return row;
        }
    };

    let got = text_of(&markdown);

    // Markdown carries the structure (headings, tables, footnotes), and plain text re-wraps and has
    // no markers. So a phrase is looked for with its whitespace normalised, a needle with Markdown
    // syntax in it only in the Markdown run, and `mustNotContain` only there too (plain text keeps
    // a running header that Markdown drops).
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let (markdown_text, plain_text) = (flat(&got), flat(&text_of(&plain)));

    for needle in &expectation.must_contain {
        let needle_flat = flat(needle);
        let syntax = needle.starts_with(['#', '|', '[', '<']);

        if !markdown_text.contains(&needle_flat) {
            row.problems.push(format!("markdown: missing {needle:?}"));
        }

        if !syntax && !plain_text.contains(&needle_flat) {
            row.problems.push(format!("plain: missing {needle:?}"));
        }
    }

    for needle in &expectation.must_not_contain {
        if markdown_text.contains(&flat(needle)) {
            row.problems.push(format!("markdown: contains {needle:?}"));
        }
    }

    row.pages = markdown
        .pages
        .as_ref()
        .map_or("-".to_owned(), |p| p.len().to_string());
    row.tables = markdown.tables.len().to_string();

    if let Some(pages) = expectation.pages
        && markdown.pages.as_ref().map(Vec::len) != Some(pages)
    {
        row.problems
            .push(format!("pages {}, expected {pages}", row.pages));
    }

    if let Some(tables) = expectation.tables
        && markdown.tables.len() != tables
    {
        row.problems
            .push(format!("tables {}, expected {tables}", row.tables));
    }

    if update {
        fs::write(&expected_path, &got).unwrap();

        return row;
    }

    let expected = fs::read_to_string(&expected_path).unwrap_or_else(|error| {
        panic!(
            "{}: {error}; record it with UPDATE_CORPUS=1 cargo test accuracy",
            expected_path.display()
        )
    });

    row.similarity = similarity(&normalise(&got), &normalise(&expected));

    if row.similarity < expectation.min_similarity {
        row.problems.push(format!(
            "similarity {:.4} is below {}",
            row.similarity, expectation.min_similarity
        ));
    }

    row
}

#[test]
fn accuracy_corpus_matches_its_expectations() {
    let update = std::env::var_os("UPDATE_CORPUS").is_some_and(|value| value == "1");
    let rows: Vec<Row> = CASES
        .iter()
        .map(|&(file, mime)| check(file, mime, update))
        .collect();
    let mut table = format!(
        "\n{:<30} {:>10} {:>6} {:>7}  result\n",
        "case", "similarity", "pages", "tables"
    );

    for row in &rows {
        let _ = writeln!(
            table,
            "{:<30} {:>10.4} {:>6} {:>7}  {}",
            row.case,
            row.similarity,
            row.pages,
            row.tables,
            if row.problems.is_empty() {
                "ok"
            } else {
                "FAIL"
            }
        );
    }

    println!("{table}");

    if update {
        println!(
            "UPDATE_CORPUS=1: expected files rewritten; review the diff before committing it."
        );
    }

    let failures: Vec<String> = rows
        .iter()
        .flat_map(|row| {
            row.problems
                .iter()
                .map(move |problem| format!("{}: {problem}", row.case))
        })
        .collect();

    assert!(failures.is_empty(), "{table}\n{}", failures.join("\n"));
}

#[test]
fn similarity_measures_the_edit_distance() {
    let chars = |text: &str| text.chars().collect::<Vec<_>>();

    assert!((similarity(&chars("abcd"), &chars("abcd")) - 1.0).abs() < f64::EPSILON);
    assert!((similarity(&chars("abcd"), &chars("abxd")) - 0.75).abs() < f64::EPSILON);
    assert!((similarity(&chars(""), &chars("")) - 1.0).abs() < f64::EPSILON);
    assert!(similarity(&chars("abc"), &chars("xyz")).abs() < f64::EPSILON);
}

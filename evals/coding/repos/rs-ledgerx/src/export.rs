//! Exports: one row for each posting a query selects, as CSV or as JSON lines.
use moneyfmt::format_money;

use crate::filters::Query;
use crate::journal::Journal;
use crate::report::Options;

/// The output format of `export`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Csv,
    Json,
}

impl Format {
    pub fn parse(text: &str) -> Option<Format> {
        match text {
            "csv" => Some(Format::Csv),
            "json" => Some(Format::Json),
            _ => None,
        }
    }
}

/// Quotes a CSV field when it holds a comma, a quote or a line break.
pub fn csv_field(text: &str) -> String {
    if text.contains([',', '"', '\n']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text.to_string()
    }
}

/// Escapes text for a JSON string.
pub fn json_string(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The rows of an export. CSV starts with a header line.
pub fn rows(journal: &Journal, query: &Query, format: Format, options: &Options) -> Vec<String> {
    let mut lines = Vec::new();
    if format == Format::Csv {
        lines.push("date,cleared,payee,account,amount,currency".to_string());
    }
    for transaction in journal.transactions.iter().filter(|t| query.transaction_matches(t)) {
        for posting in transaction.postings.iter().filter(|p| query.posting_matches(p)) {
            let Some(amount) = &posting.amount else { continue };
            let shown = format_money(amount, options.decimal_mark);
            let number = shown.trim_end_matches(amount.currency.as_str()).trim_end().to_string();
            match format {
                Format::Csv => lines.push(format!(
                    "{},{},{},{},{},{}",
                    transaction.date,
                    if transaction.cleared { "yes" } else { "no" },
                    csv_field(&transaction.payee),
                    csv_field(posting.account.as_str()),
                    csv_field(&number),
                    amount.currency
                )),
                Format::Json => lines.push(format!(
                    "{{\"date\":{},\"cleared\":{},\"payee\":{},\"account\":{},\"cents\":{},\"currency\":{}}}",
                    json_string(&transaction.date.to_string()),
                    transaction.cleared,
                    json_string(&transaction.payee),
                    json_string(posting.account.as_str()),
                    amount.cents,
                    json_string(&amount.currency)
                )),
            }
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dates::Date;

    fn journal() -> Journal {
        Journal::parse("2026-03-01 * Bar, \"The\" Grill\n    expenses:food   $12.5\n    assets:cash\n").unwrap()
    }

    fn all() -> Query {
        Query::parse("", Date::new(2026, 4, 1).unwrap()).unwrap()
    }

    #[test]
    fn csv_quotes_fields() {
        let lines = rows(&journal(), &all(), Format::Csv, &Options::default());
        assert_eq!(lines[0], "date,cleared,payee,account,amount,currency");
        assert_eq!(lines[1], "2026-03-01,yes,\"Bar, \"\"The\"\" Grill\",expenses:food,12.50,USD");
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn csv_follows_the_decimal_mark() {
        let options = Options { depth: 0, decimal_mark: ',' };
        assert!(rows(&journal(), &all(), Format::Csv, &options)[1].ends_with("\"12,50\",USD"));
    }

    #[test]
    fn json_lines() {
        let lines = rows(&journal(), &all(), Format::Json, &Options::default());
        assert_eq!(lines[0], "{\"date\":\"2026-03-01\",\"cleared\":true,\"payee\":\"Bar, \\\"The\\\" Grill\",\"account\":\"expenses:food\",\"cents\":1250,\"currency\":\"USD\"}");
    }

    #[test]
    fn formats() {
        assert_eq!(Format::parse("csv"), Some(Format::Csv));
        assert_eq!(Format::parse("xml"), None);
    }
}

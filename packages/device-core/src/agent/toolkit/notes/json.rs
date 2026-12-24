//! How a written `.json` file parses, for the edit check: strictly, and with comments and trailing commas allowed (the
//! settings files of editors, which a strict parse would call broken).

use std::path::Path;

use super::names::flat;

const REASON_CHARS: usize = 160;

/// How a written `.json` file parsed: strictly, with comments and trailing commas allowed, and the reason it did not;
/// and whether the text it replaced parsed strictly (`None` for a new file).
pub(in crate::agent::toolkit) struct Json {
    pub(super) strict: bool,
    pub(super) loose: bool,
    pub(super) reason: String,
    pub(super) was_strict: Option<bool>,
}

pub(super) fn is_json(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
}

pub(super) fn parse_json(text: &str, before: Option<&str>) -> Json {
    let parse = |text: &str| {
        serde_json::from_str::<serde::de::IgnoredAny>(text.strip_prefix('\u{feff}').unwrap_or(text))
            .map(|_| ())
    };
    let strict = parse(text);

    Json {
        loose: strict.is_ok() || parse(&strip_jsonc(text)).is_ok(),
        reason: strict
            .as_ref()
            .err()
            .map(|error| flat(&error.to_string(), REASON_CHARS))
            .unwrap_or_default(),
        strict: strict.is_ok(),
        was_strict: before.map(|before| parse(before).is_ok()),
    }
}

/// `text` without its `//` and `/* */` comments and the commas before a closing bracket: JSON as an editor's settings
/// files write it.
fn strip_jsonc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut in_string = false;

    while let Some(c) = chars.next() {
        if in_string {
            out.push(c);

            match c {
                '\\' => out.extend(chars.next()),
                '"' => in_string = false,
                _ => {}
            }

            continue;
        }

        match c {
            '"' => {
                in_string = true;
                out.push(c);
            }
            '/' if chars.peek() == Some(&'/') => {
                while chars.next_if(|next| *next != '\n').is_some() {}
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();

                let mut last = ' ';

                for next in chars.by_ref() {
                    if last == '*' && next == '/' {
                        break;
                    }

                    last = next;
                }

                out.push(' ');
            }
            _ => out.push(c),
        }
    }

    drop_trailing_commas(&out)
}

fn drop_trailing_commas(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let (mut in_string, mut escaped) = (false, false);

    for (at, c) in chars.iter().enumerate() {
        if in_string {
            in_string = !(*c == '"' && !escaped);
            escaped = *c == '\\' && !escaped;
        } else if *c == '"' {
            in_string = true;
        } else if *c == ','
            && chars[at + 1..]
                .iter()
                .find(|next| !next.is_whitespace())
                .is_some_and(|next| matches!(next, '}' | ']'))
        {
            continue;
        }

        out.push(*c);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_is_judged_strictly_and_a_file_with_comments_is_not_called_broken() {
        let strict = parse_json("{\"a\": [1, 2]}\r\n", None);

        assert!(strict.strict && strict.loose);
        assert!(parse_json("\u{feff}{}", None).strict);

        let bad = parse_json("{\"a\": 1,}", None);

        assert!(
            !bad.strict && bad.loose,
            "a trailing comma is a settings-file habit"
        );
        assert!(bad.reason.contains("line 1 column"), "{}", bad.reason);

        // The shape of this repository's own `.oxlintrc.json`: a comment first, trailing commas, `//` inside a string.
        let commented = parse_json(
            "// the rules\n{\n  \"url\": \"http://x//y\", /* c */\n  \"rules\": [1, 2,],\n}\n",
            None,
        );

        assert!(!commented.strict && commented.loose);
        // Not JSON in any spelling, and a comment-looking text inside a string is not a comment.
        assert!(!parse_json("{ \"a\": ", None).loose);
        assert!(!parse_json("{ not json", None).loose);
        assert!(!parse_json("{ \"a\": \"/* x */\" ,, }", None).loose);
        assert_eq!(parse_json("{}", Some("{")).was_strict, Some(false));
        assert_eq!(parse_json("{}", Some("{}")).was_strict, Some(true));
        assert_eq!(parse_json("{}", None).was_strict, None);
    }

    #[test]
    fn a_json_name_is_matched_by_its_extension() {
        assert!(is_json(Path::new("/w/a.json")) && is_json(Path::new("/w/A.JSON")));
        assert!(!is_json(Path::new("/w/a.jsonl")) && !is_json(Path::new("/w/json")));
    }
}

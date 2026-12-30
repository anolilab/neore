//! What goes out on stdout: one line of JSON, `{"version":1,"type":"result",…}` or `{"version":1,"type":"error","code":"…"}`.

use tinyasr::Word;

use crate::Failure;
use crate::cover::Span;
use crate::recognize::Text;

pub fn error(failure: Failure) -> String {
    format!(
        "{{\"version\":1,\"type\":\"error\",\"code\":\"{}\"}}",
        failure.code()
    )
}

pub fn result(text: &Text) -> String {
    let language = text
        .language
        .map_or("null".to_owned(), |language| quoted(language.code));
    let probability = text
        .probability
        .map_or("null".to_owned(), |probability| format!("{probability:.3}"));
    let segments: Vec<(Span, String)> = text
        .pieces
        .iter()
        .filter_map(|piece| Some(((piece.first()?.start, piece.last()?.end), written(piece))))
        .collect();
    let whole = joined(
        segments.iter().map(|(_, text)| text.clone()),
        text.language.is_none_or(|language| language.spaces),
    );
    let segments: Vec<String> = segments
        .iter()
        .map(|((from, to), text)| {
            format!(
                "{{\"start\":{from:.2},\"end\":{to:.2},\"text\":{}}}",
                quoted(text)
            )
        })
        .collect();
    let missing: Vec<String> = text
        .missing
        .iter()
        .map(|(from, to)| format!("{{\"start\":{from:.2},\"end\":{to:.2}}}"))
        .collect();

    format!(
        "{{\"version\":1,\"type\":\"result\",\"language\":{language},\"probability\":{probability},\"text\":{},\"segments\":[{}],\"repaired\":{},\"missing\":[{}]}}",
        quoted(&whole),
        segments.join(","),
        text.repaired,
        missing.join(","),
    )
}

/// Sentences as one text.
pub fn joined(sentences: impl Iterator<Item = String>, spaces: bool) -> String {
    let sentences: Vec<String> = sentences.collect();

    sentences.join(if spaces { " " } else { "" })
}

pub fn written(piece: &[Word]) -> String {
    let mut out = String::new();

    for word in piece {
        if !word.join && !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&word.text);
    }

    out
}

/// A JSON string.
pub fn quoted(text: &str) -> String {
    let mut out = String::from("\"");

    for letter in text.chars() {
        match letter {
            '"' | '\\' => out.extend(['\\', letter]),
            letter if letter.is_control() => out.push_str(&format!("\\u{:04x}", letter as u32)),
            letter => out.push(letter),
        }
    }

    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::languages::Language;

    fn word(text: &str, start: f32, end: f32, join: bool) -> Word {
        Word {
            text: text.into(),
            start,
            end,
            join,
        }
    }

    #[test]
    fn writes_the_result_as_one_line_of_json() {
        let text = Text {
            language: Language::find("en"),
            probability: Some(0.98),
            pieces: vec![
                vec![
                    word("Say", 0.0, 0.5, false),
                    word("\"hi\\\n\".", 0.5, 1.0, false),
                ],
                vec![word("Done.", 2.0, 2.5, false)],
            ],
            repaired: 1,
            missing: vec![(3.0, 5.25)],
        };

        assert_eq!(
            result(&text),
            r#"{"version":1,"type":"result","language":"en","probability":0.980,"text":"Say \"hi\\\u000a\". Done.","segments":[{"start":0.00,"end":1.00,"text":"Say \"hi\\\u000a\"."},{"start":2.00,"end":2.50,"text":"Done."}],"repaired":1,"missing":[{"start":3.00,"end":5.25}]}"#
        );
    }

    #[test]
    fn writes_no_speech_as_an_empty_text() {
        assert_eq!(
            result(&Text::default()),
            r#"{"version":1,"type":"result","language":null,"probability":null,"text":"","segments":[],"repaired":0,"missing":[]}"#
        );
    }

    #[test]
    fn puts_no_spaces_into_japanese() {
        let text = Text {
            language: Language::find("ja"),
            pieces: vec![
                vec![word("はい。", 0.0, 1.0, false)],
                vec![word("いいえ", 1.0, 2.0, false), word("。", 2.0, 2.0, true)],
            ],
            ..Text::default()
        };

        assert!(result(&text).contains(r#""text":"はい。いいえ。""#));
    }
}

//! What the check of `recognize` changes: each recording by the engine alone, with its wide and its narrow search, and with the check.
//! `tools/dictation-bench/guard.py` feeds it and makes the tables of the README.
//!
//! `guard <models folder>`; on stdin lines of `<language or auto><tab><wav>`, on stdout a line of JSON for each.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, Write};

use dictation_tinyasr::languages::LANGUAGES;
use dictation_tinyasr::models::Folder;
use dictation_tinyasr::recognize::{NARROW, Recogniser, Text, WIDE};
use dictation_tinyasr::request::{Request, Spoken};
use dictation_tinyasr::{reply, wav};

/// Each word with its times, to see whether one of the engine's own was moved, changed or lost.
fn words(text: &Text) -> String {
    let words: Vec<String> = text
        .pieces
        .iter()
        .flatten()
        .map(|word| {
            format!(
                "[{},{:.2},{:.2}]",
                reply::quoted(&word.text),
                word.start,
                word.end
            )
        })
        .collect();

    words.join(",")
}

fn main() {
    let folder = Folder::new(std::env::args_os().nth(1).expect("the models folder"));
    let auto = Spoken::OneOf {
        candidates: LANGUAGES.iter().collect(),
        fallback: None,
    };
    let requests: HashMap<&str, Request> = LANGUAGES
        .iter()
        .map(|language| (language.code, Spoken::Known(language)))
        .chain([("auto", auto)])
        .map(|(code, spoken)| {
            (
                code,
                Request {
                    spoken,
                    words: Vec::new(),
                },
            )
        })
        .collect();
    let mut loaded: HashMap<&str, Recogniser> = HashMap::new();

    for line in std::io::stdin().lock().lines() {
        let line = line.expect("a line");
        let (language, path) = line.split_once('\t').expect("a language and a path");
        let (code, request) = requests.get_key_value(language).expect("a language");
        let recogniser = loaded
            .entry(code)
            .or_insert_with(|| Recogniser::new(&folder, request).expect("the models"));
        let audio = wav::read(&mut File::open(path).expect("the recording")).expect("a recording");
        let alone = |beam| {
            recogniser
                .engine_alone(audio.clone(), beam)
                .expect("a text")
        };
        let (wide, narrow) = (alone(WIDE), alone(NARROW));
        let checked = recogniser.recognise(audio.clone()).expect("a text");
        let speech = recogniser.speech(&audio).expect("a listen");
        let speech: Vec<String> = speech
            .iter()
            .map(|(from, to)| format!("[{from:.2},{to:.2}]"))
            .collect();

        writeln!(
            std::io::stdout(),
            r#"{{"wide":{},"narrow":{},"checked":{},"wide_words":[{}],"checked_words":[{}],"speech":[{}]}}"#,
            reply::result(&wide),
            reply::result(&narrow),
            reply::result(&checked),
            words(&wide),
            words(&checked),
            speech.join(","),
        )
        .expect("stdout");
    }
}

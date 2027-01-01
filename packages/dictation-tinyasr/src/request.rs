//! What comes before the audio on stdin. The person's own words are in it, so they are on no command line, which other accounts on the
//! computer can read, and in no file. The caller can send it before the recording ends, so the model loads while the person speaks.
//!
//! ```text
//! neore-dictation 1
//! language auto
//! candidate de
//! candidate en
//! fallback de
//! word Kubernetes
//!
//! ```
//!
//! UTF-8 lines and an empty line at the end; the WAV follows at once. `auto` finds out which of the candidates is spoken: the languages whose
//! packs the caller has.

use std::io::Read;

use crate::Failure;
use crate::languages::{LANGUAGES, Language};

const GREETING: &str = "neore-dictation 1";
/// Room for the greeting and the most words of the longest kind.
const MAX_BYTES: usize = 16 * 1024;
/// The limits the app's settings keep to (`words.ts`; `helper.limits.test.ts` there compares them).
const MAX_WORDS: usize = 50;
const MAX_WORD_CHARS: usize = 40;

#[derive(Debug, PartialEq)]
pub enum Spoken {
    Known(&'static Language),
    OneOf {
        /// At least one, none twice.
        candidates: Vec<&'static Language>,
        /// The candidate to take when the recording does not tell.
        fallback: Option<&'static Language>,
    },
}

#[derive(Debug, PartialEq)]
pub struct Request {
    pub spoken: Spoken,
    pub words: Vec<String>,
}

fn known(code: &str) -> Result<&'static Language, Failure> {
    Language::find(code).ok_or(Failure::Request)
}

/// Reads the request and not one byte of the audio after it.
pub fn read(input: &mut impl Read) -> Result<Request, Failure> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];

    while !head.ends_with(b"\n\n") {
        if head.len() == MAX_BYTES || input.read_exact(&mut byte).is_err() {
            return Err(Failure::Request);
        }
        head.push(byte[0]);
    }

    parse(std::str::from_utf8(&head).map_err(|_| Failure::Request)?)
}

fn parse(head: &str) -> Result<Request, Failure> {
    let mut lines = head.trim_end_matches('\n').split('\n');

    if lines.next() != Some(GREETING) {
        return Err(Failure::Request);
    }

    let mut language = None;
    let mut candidates: Vec<&'static Language> = Vec::new();
    let mut fallback = None;
    let mut words = Vec::new();

    for line in lines {
        match line.split_once(' ') {
            Some(("language", code)) if language.is_none() => language = Some(code),
            Some(("candidate", code)) if candidates.len() < LANGUAGES.len() => {
                candidates.push(known(code)?)
            }
            Some(("fallback", code)) if fallback.is_none() => fallback = Some(known(code)?),
            Some(("word", word))
                if words.len() < MAX_WORDS
                    && !word.trim().is_empty()
                    && word.chars().count() <= MAX_WORD_CHARS =>
            {
                words.push(word.trim().to_owned())
            }
            _ => return Err(Failure::Request),
        }
    }

    let twice = candidates
        .iter()
        .enumerate()
        .any(|(at, one)| candidates[..at].contains(one));
    let spoken = match language {
        Some("auto")
            if !candidates.is_empty()
                && !twice
                && fallback.is_none_or(|fallback| candidates.contains(&fallback)) =>
        {
            Spoken::OneOf {
                candidates,
                fallback,
            }
        }
        Some(code) if candidates.is_empty() && fallback.is_none() => Spoken::Known(known(code)?),
        _ => return Err(Failure::Request),
    };

    Ok(Request { spoken, words })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_the_request_and_leaves_the_audio() {
        let mut input = "neore-dictation 1\nlanguage auto\ncandidate de\ncandidate en\nfallback de\nword Zoë Müller\nword k8s\n\nRIFF".as_bytes();
        let [de, en] = ["de", "en"].map(|code| Language::find(code).unwrap());

        assert_eq!(
            read(&mut input),
            Ok(Request {
                spoken: Spoken::OneOf {
                    candidates: vec![de, en],
                    fallback: Some(de)
                },
                words: vec!["Zoë Müller".into(), "k8s".into()]
            })
        );
        assert_eq!(input, b"RIFF");
        assert_eq!(
            read(&mut &b"neore-dictation 1\nlanguage de\n\n"[..]),
            Ok(Request {
                spoken: Spoken::Known(de),
                words: vec![]
            })
        );
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        let many = format!("language en\n{}", "word a\n".repeat(MAX_WORDS + 1));
        let long = format!("language en\nword {}\n", "a".repeat(MAX_WORD_CHARS + 1));

        for lines in [
            "",
            "language ru\n",
            "language en\nlanguage de\n",
            "language en\nfallback de\n",
            "language en\ncandidate en\n",
            "language en\nspeed fast\n",
            "language auto\n",
            "language auto\ncandidate ru\n",
            "language auto\ncandidate en\ncandidate en\n",
            "language auto\ncandidate en\nfallback de\n",
            &many,
            &long,
        ] {
            assert_eq!(
                read(&mut format!("{GREETING}\n{lines}\n").as_bytes()),
                Err(Failure::Request),
                "{lines:?}"
            );
        }

        for head in [
            "",
            "RIFF\n\n",
            "neore-dictation 2\nlanguage en\n\n",
            "neore-dictation 1\nlanguage en",
        ] {
            assert_eq!(
                read(&mut head.as_bytes()),
                Err(Failure::Request),
                "{head:?}"
            );
        }

        assert_eq!(
            read(&mut &b"neore-dictation 1\nword \xff\n\n"[..]),
            Err(Failure::Request)
        );
        assert_eq!(read(&mut std::io::repeat(b'a')), Err(Failure::Request));
    }
}

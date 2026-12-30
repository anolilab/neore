//! Which words of another pass belong into a gap of the first. The first pass's own words are never changed, removed or moved: another pass
//! finds the words of the gap and can get the others wrong. What cannot be told apart from the words beside the gap is not taken, and the
//! gap is reported: an honest gap is better than a sentence nobody said.

use tinyasr::Word;

use crate::cover::{Span, overlap};

/// Two passes date the start of a word they both heard this close to each other, in seconds. The same word said twice is further apart.
const SAME_TIME: f32 = 0.3;
/// How much of the longer of two words has to be in the other for them to be one word that two passes spell differently.
const SAME_WORD: f32 = 0.6;
/// Seconds of speech there have to be for each letter: faster than anybody speaks. The engine can write words for a noise.
const FASTEST_LETTER: f32 = 0.03;

/// Letters and digits alone, in small letters: how two passes are compared.
pub fn plain(text: &str) -> String {
    text.chars()
        .filter(|letter| letter.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// The length of the longest common subsequence.
fn common(one: &[char], other: &[char]) -> usize {
    let mut row = vec![0; other.len() + 1];

    for letter in one {
        let mut before = 0;

        for (at, with) in other.iter().enumerate() {
            let above = row[at + 1];

            row[at + 1] = if letter == with {
                before + 1
            } else {
                above.max(row[at])
            };
            before = above;
        }
    }

    row[other.len()]
}

fn is_same(one: &Word, other: &Word) -> bool {
    let [letters, others] =
        [one, other].map(|word| plain(&word.text).chars().collect::<Vec<char>>());

    (one.start - other.start).abs() <= SAME_TIME
        && !letters.is_empty()
        && common(&letters, &others) as f32 >= SAME_WORD * letters.len().max(others.len()) as f32
}

/// What stands at one side of the gap in another pass.
#[derive(Clone, Copy, Debug)]
pub enum Side<'a> {
    /// The pass begins or ends there, and nothing of the first pass's words can be in it: silence parts them, or there are none.
    Clear,
    /// The pass begins or ends there, inside speech that can be the rest of the word beside it.
    Blurred,
    /// The pass goes on, and has to have heard this word of the first pass at the same time.
    Word(&'a Word),
}

/// The words another pass has for the gap: those between its two sides, and none when one side cannot be told.
pub fn placed<'a>(again: &'a [Word], before: Side, after: Side) -> &'a [Word] {
    let from = match before {
        Side::Clear => Some(0),
        Side::Blurred => None,
        Side::Word(word) => again
            .iter()
            .rposition(|other| is_same(word, other))
            .map(|at| at + 1),
    };
    let to = match after {
        Side::Clear => Some(again.len()),
        Side::Blurred => None,
        Side::Word(word) => again.iter().position(|other| is_same(word, other)),
    };

    match (from, to) {
        (Some(from), Some(to)) if from < to => &again[from..to],
        _ => &[],
    }
}

/// Whether so many letters can have been said in the speech of the gap.
pub fn is_sayable(words: &[Word], speech: &[Span], gap: Span) -> bool {
    let letters: usize = words
        .iter()
        .map(|word| plain(&word.text).chars().count())
        .sum();

    letters > 0 && overlap(speech, gap) >= letters as f32 * FASTEST_LETTER
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Words that end at the given seconds.
    fn said(words: &[(&str, f32)]) -> Vec<Word> {
        words
            .iter()
            .map(|&(text, end)| Word {
                text: text.into(),
                start: end - 0.3,
                end,
                join: false,
            })
            .collect()
    }

    fn texts(words: &[Word]) -> Vec<&str> {
        words.iter().map(|word| word.text.as_str()).collect()
    }

    #[test]
    fn takes_what_the_other_pass_has_between_the_same_two_words() {
        let first = said(&[("Close", 0.5), ("it.", 0.8), ("Then", 4.0)]);
        let again = said(&[
            ("Clothes", 0.5),
            ("it.", 0.9),
            ("Open", 1.8),
            ("the", 2.0),
            ("door.", 2.4),
            ("then", 4.1),
            ("go", 4.4),
        ]);

        assert_eq!(
            texts(placed(&again, Side::Word(&first[1]), Side::Word(&first[2]))),
            ["Open", "the", "door."]
        );
        assert_eq!(
            texts(placed(&again, Side::Clear, Side::Word(&first[2]))),
            ["Clothes", "it.", "Open", "the", "door."]
        );
    }

    #[test]
    fn keeps_a_word_that_the_next_sentence_begins_with_too() {
        // "La respuesta es no. | No lo hagas." with the first sentence left out.
        let first = said(&[("No", 3.0), ("lo", 3.2), ("hagas.", 3.6)]);
        let again = said(&[
            ("La", 0.4),
            ("respuesta", 1.0),
            ("es", 1.2),
            ("no.", 1.6),
            ("No", 3.0),
            ("lo", 3.2),
            ("hagas.", 3.6),
        ]);

        assert_eq!(
            texts(placed(&again, Side::Clear, Side::Word(&first[0]))),
            ["La", "respuesta", "es", "no."]
        );
    }

    #[test]
    fn takes_nothing_when_it_cannot_tell_where_the_gap_ends() {
        // The same word at another time is another word, and another word at the same time says nothing.
        let first = said(&[("Prüfe", 0.5), ("Version", 6.0)]);

        for last in [("Version", 3.0), ("Wärme", 6.0)] {
            let again = said(&[("Prüfe", 0.5), ("die", 1.0), last]);

            assert_eq!(
                placed(&again, Side::Word(&first[0]), Side::Word(&first[1])),
                []
            );
        }

        assert_eq!(placed(&first, Side::Clear, Side::Blurred), []);
    }

    #[test]
    fn refuses_more_words_than_anybody_can_say() {
        let words = said(&[("czyli", 1.1), ("około", 1.2), ("dwieście", 1.3)]);

        assert!(is_sayable(&words, &[(1.0, 2.0)], (0.0, 3.0)));
        assert!(!is_sayable(&words, &[(1.0, 1.3)], (0.0, 3.0)));
        assert!(!is_sayable(&[], &[(1.0, 2.0)], (0.0, 3.0)));
    }
}

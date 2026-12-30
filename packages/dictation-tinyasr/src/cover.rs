//! Whether the words cover the speech. The engine can leave out a stretch of speech without a word about it: its wide search can end on
//! "nothing was said" for a sentence spoken fast (dkaraush/tinyasr#91), and its own voice detection can miss a voice that starts at once
//! or is quieter than what came before (dkaraush/tinyasr#107). A second pass with another search finds only the first kind, so this looks
//! for speech between two words instead: a word begins where its first sound was heard, whatever is missing before it.

use tinyasr::Word;

use crate::SAMPLE_RATE;

/// A stretch of the recording in seconds.
pub type Span = (f32, f32);

/// Speech between two words, in seconds, from which something counts as left out. `guard.py` measures what it finds and what it takes for a
/// gap by mistake; the README has the table.
pub const LEFT_OUT: f32 = 1.2;

/// Seconds of speech in a stretch.
pub fn overlap(speech: &[Span], (from, to): Span) -> f32 {
    speech
        .iter()
        .map(|&(start, end)| (end.min(to) - start.max(from)).max(0.0))
        .sum()
}

/// The stretch without the silence at its ends.
pub fn trimmed(speech: &[Span], (from, to): Span) -> Span {
    let inside = || {
        speech
            .iter()
            .filter(|&&(start, end)| end > from && start < to)
    };
    let start = inside().map(|&(start, _)| start).fold(to, f32::min);
    let end = inside().map(|&(_, end)| end).fold(from, f32::max);

    (start.max(from), end.min(to))
}

/// Seconds for a word at so many for each letter and digit; a digit is a word to say.
fn spoken(word: &Word, letter: f32, digit: f32) -> f32 {
    let digits = word.text.chars().filter(char::is_ascii_digit).count() as f32;
    let letters = word
        .text
        .chars()
        .filter(|letter| letter.is_alphanumeric())
        .count() as f32
        - digits;

    letter * letters + digit * digits
}

/// The end of a word, or as long after its start as a slow speaker can take for it when that is sooner: the engine can write the full stop
/// behind a word only after the sentence it left out, and dates the word up to there.
fn end_of(word: &Word) -> f32 {
    word.end.min(word.start + 0.2 + spoken(word, 0.11, 0.5))
}

/// Before this a word cannot be over, whatever end the engine gives it: speech up to here can be the word itself.
pub fn soonest_end(word: &Word) -> f32 {
    end_of(word).max(word.start + spoken(word, 0.07, 0.2))
}

/// The stretch between word `at` and the one before it; for the number of words, the one after the last.
pub fn between(words: &[Word], at: usize, end: f32) -> Span {
    let from = if at == 0 { 0.0 } else { end_of(&words[at - 1]) };
    let to = words.get(at).map_or(end, |word| word.start);

    (from, to.max(from))
}

/// The samples of a stretch.
pub fn samples(audio: &[f32], (from, to): Span) -> &[f32] {
    let at = |seconds: f32| ((seconds * SAMPLE_RATE as f32) as usize).min(audio.len());

    &audio[at(from)..at(to).max(at(from))]
}

/// Both lists as one, in order, with what overlaps made one stretch.
pub fn joined(mut speech: Vec<Span>, more: &[Span]) -> Vec<Span> {
    speech.extend(more);
    speech.sort_by(|one, other| one.0.total_cmp(&other.0));

    let mut out: Vec<Span> = Vec::with_capacity(speech.len());

    for (from, to) in speech {
        match out.last_mut() {
            Some(last) if from <= last.1 => last.1 = last.1.max(to),
            _ => out.push((from, to)),
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(start: f32, end: f32) -> Word {
        Word {
            text: "word".into(),
            start,
            end,
            join: false,
        }
    }

    #[test]
    fn looks_between_the_words_and_at_both_ends() {
        let words = [word(1.0, 1.5), word(4.0, 4.5)];

        assert_eq!(
            [0, 1, 2].map(|at| between(&words, at, 9.0)),
            [(0.0, 1.0), (1.5, 4.0), (4.5, 9.0)]
        );
        assert_eq!(between(&[], 0, 9.0), (0.0, 9.0));
    }

    #[test]
    fn sees_a_gap_behind_a_word_whose_full_stop_came_late() {
        let late = Word {
            text: "demais.".into(),
            start: 1.8,
            end: 4.9,
            join: false,
        };
        let number = Word {
            text: "017123456789.".into(),
            start: 1.0,
            end: 7.0,
            join: false,
        };

        assert!(between(&[late], 1, 9.0).0 < 3.3);
        assert_eq!(between(&[number], 1, 9.0).0, 7.0);
    }

    #[test]
    fn does_not_take_a_word_for_over_before_it_can_be() {
        let short = Word {
            text: "space.".into(),
            start: 20.28,
            end: 20.32,
            join: false,
        };

        assert!(soonest_end(&short) > 20.6);
        assert_eq!(soonest_end(&word(1.0, 1.5)), 1.5);
    }

    #[test]
    fn counts_the_speech_of_a_stretch_and_not_its_pauses() {
        let speech = [(0.5, 1.5), (3.0, 4.0)];

        assert_eq!(overlap(&speech, (1.0, 3.5)), 1.0);
        assert_eq!(trimmed(&speech, (1.0, 9.0)), (1.0, 4.0));
        assert_eq!(trimmed(&speech, (1.6, 9.0)), (3.0, 4.0));
    }

    #[test]
    fn joins_what_two_listens_heard() {
        assert_eq!(
            joined(vec![(0.0, 1.0), (4.0, 5.0)], &[(0.5, 2.0), (3.0, 3.5)]),
            [(0.0, 2.0), (3.0, 3.5), (4.0, 5.0)]
        );
    }
}

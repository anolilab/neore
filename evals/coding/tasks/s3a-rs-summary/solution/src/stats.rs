use std::collections::HashSet;

/// The average word length, 0.0 for empty text.
pub fn average_word_length(text: &str) -> f64 {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() {
        return 0.0;
    }
    words.iter().map(|word| word.len()).sum::<usize>() as f64 / words.len() as f64
}

fn trimmed(text: &str) -> impl Iterator<Item = &str> {
    text.split_whitespace().map(|word| word.trim_matches(|c: char| !c.is_alphanumeric()))
}

/// The longest word (the first on a tie), with punctuation trimmed from its ends.
pub fn longest_word(text: &str) -> Option<String> {
    let mut best: Option<&str> = None;
    for word in trimmed(text).filter(|word| !word.is_empty()) {
        if best.map_or(true, |current| word.chars().count() > current.chars().count()) {
            best = Some(word);
        }
    }
    best.map(str::to_string)
}

/// How many different words there are, ignoring case and punctuation around a word.
pub fn distinct_words(text: &str) -> usize {
    trimmed(text).filter(|word| !word.is_empty()).map(str::to_lowercase).collect::<HashSet<_>>().len()
}

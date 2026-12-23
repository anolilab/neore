/// Counts the words in `text`.
pub fn count_words(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.split(' ').count()
}

/// The longest word (the first on a tie).
pub fn longest(text: &str) -> Option<&str> {
    let mut best: Option<&str> = None;
    for word in text.split_whitespace() {
        if best.map_or(true, |current| word.chars().count() > current.chars().count()) {
            best = Some(word);
        }
    }
    best
}

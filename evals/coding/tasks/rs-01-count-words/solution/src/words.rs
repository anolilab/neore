/// Counts the words in `text`.
pub fn count_words(text: &str) -> usize {
    text.split_whitespace().count()
}

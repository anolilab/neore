/// The average word length, 0.0 for empty text.
pub fn average_word_length(text: &str) -> f64 {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() {
        return 0.0;
    }
    words.iter().map(|word| word.len()).sum::<usize>() as f64 / words.len() as f64
}

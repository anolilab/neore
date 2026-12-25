use std::collections::HashMap;

/// The average word length, 0.0 for empty text.
pub fn average_word_length(text: &str) -> f64 {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() {
        return 0.0;
    }
    words.iter().map(|word| word.len()).sum::<usize>() as f64 / words.len() as f64
}

/// The word that occurs most often (lower case, punctuation trimmed); the alphabetically first on a tie.
pub fn most_common(text: &str) -> Option<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for word in text.split_whitespace() {
        let word = word.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
        if !word.is_empty() {
            *counts.entry(word).or_insert(0) += 1;
        }
    }
    counts
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
        .map(|(word, _)| word)
}

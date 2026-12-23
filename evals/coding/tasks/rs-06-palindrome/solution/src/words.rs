/// Counts the words in `text`.
pub fn count_words(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.split(' ').count()
}

/// True when `text` reads the same both ways, ignoring case and anything but letters and digits.
pub fn is_palindrome(text: &str) -> bool {
    let kept: Vec<char> = text.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect();
    kept.iter().eq(kept.iter().rev())
}

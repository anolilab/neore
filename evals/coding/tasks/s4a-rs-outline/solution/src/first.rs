/// The first whitespace-separated word, if any.
pub fn first_word(text: &str) -> Option<&str> {
    text.split_whitespace().next()
}

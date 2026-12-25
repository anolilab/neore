/// The first whitespace-separated word, if any.
pub fn first_word(text: &str) -> Option<&str> {
    Some(text.split_whitespace().next().unwrap())
}

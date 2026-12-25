/// "Hello World" -> "hello-world".
pub fn slug(text: &str) -> String {
    text.split_whitespace().map(|word| word.to_lowercase()).collect::<Vec<_>>().join("-")
}

/// "Hello World" -> "hello-world".
pub fn slug(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    let mut out = words[0].to_lowercase();
    for word in &words[1..] {
        out.push('-');
        out.push_str(&word.to_lowercase());
    }
    out
}

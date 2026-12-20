/// "ada lovelace" -> "AL".
pub fn initials(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    let mut out = words[0].chars().next().unwrap().to_uppercase().to_string();
    for word in &words[1..] {
        out.extend(word.chars().next().unwrap().to_uppercase());
    }
    out
}

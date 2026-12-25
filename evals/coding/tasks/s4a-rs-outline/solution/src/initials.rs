/// "ada lovelace" -> "AL".
pub fn initials(text: &str) -> String {
    text.split_whitespace().filter_map(|word| word.chars().next()).flat_map(|c| c.to_uppercase()).collect()
}

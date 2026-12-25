/// Shifts every ASCII letter by `shift` places and keeps its case. A negative shift goes backwards.
pub fn caesar(text: &str, shift: i32) -> String {
    text.chars()
        .map(|c| match c {
            'a'..='z' => rotate(c, b'a', shift),
            'A'..='Z' => rotate(c, b'A', shift),
            _ => c,
        })
        .collect()
}

fn rotate(c: char, base: u8, shift: i32) -> char {
    let offset = (c as u8 - base) as i32 + shift;
    (offset.rem_euclid(26) as u8 + base) as char
}

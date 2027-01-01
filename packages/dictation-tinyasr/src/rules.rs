//! Writing rules a model file can name and the Japanese one does not, though the engine has them for Chinese. Without them the engine
//! gives several sentences as one word with one time, so a sentence that is missing between them cannot be seen, and ends each with a
//! Latin full stop. They are settings in the head of the file, put into the copy in memory after its SHA-256 was checked.

/// For the first language of the file, which is Japanese as it is usually written.
pub const JAPANESE: [(&str, &str); 4] = [
    ("lang.0.full_stop", "。"),
    ("lang.0.units", "char"),
    ("lang.0.ends", "。？！"),
    ("lang.0.trim", "、"),
];

fn number(model: &[u8], at: usize) -> Option<usize> {
    let bytes = model.get(at..at + 4)?;

    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize)
}

/// Where the text at `at` ends: two bytes of length, and so many bytes.
fn after_text(model: &[u8], at: usize) -> Option<usize> {
    let bytes = model.get(at..at + 2)?;

    Some(at + 2 + usize::from(u16::from_le_bytes([bytes[0], bytes[1]])))
}

fn text(value: &str) -> Option<Vec<u8>> {
    let length = u16::try_from(value.len()).ok()?;

    Some([&length.to_le_bytes(), value.as_bytes()].concat())
}

/// The model with these settings; nothing when its head is not one this knows. The head is four letters, a list of numbers by name, and a
/// list of texts by name; the weights after it stand at multiples of four.
pub fn with_rules(mut model: Vec<u8>, rules: &[(&str, &str)]) -> Option<Vec<u8>> {
    if !model.starts_with(b"TZF7") {
        return None;
    }

    let mut at = 8;

    for _ in 0..number(&model, 4)? {
        at = after_text(&model, at)? + 4;
    }

    let count = number(&model, at)?;
    let mut added = Vec::new();

    for (name, value) in rules {
        added.extend(text(name)?);
        added.extend(text(value)?);
    }

    // A name the engine does not ask for, as long as it takes to a multiple of four.
    added.extend(text("room")?);
    added.extend(text(&" ".repeat((4 - (added.len() + 2) % 4) % 4))?);

    let names = u32::try_from(count + rules.len() + 1).ok()?;

    model
        .get_mut(at..at + 4)?
        .copy_from_slice(&names.to_le_bytes());
    model.splice(at + 4..at + 4, added);
    Some(model)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_the_rules_before_the_texts_and_keeps_the_weights_in_step() {
        let model = b"TZF7\x01\0\0\0\x02\0ab\x07\0\0\0\x01\0\0\0\x01\0k\x01\0vWEIGHTS".to_vec();
        let changed = with_rules(model.clone(), &JAPANESE).unwrap();

        assert_eq!((changed.len() - model.len()) % 4, 0);
        assert_eq!(changed[..16], model[..16]);
        assert_eq!(number(&changed, 16), Some(6));
        assert!(changed.ends_with(b"\x01\0k\x01\0vWEIGHTS"));
    }

    #[test]
    fn refuses_a_head_it_does_not_know() {
        for model in [
            &b""[..],
            b"TZF6\0\0\0\0\0\0\0\0",
            b"TZF7",
            b"TZF7\xff\xff\xff\xff\x01\0a",
        ] {
            assert_eq!(with_rules(model.to_vec(), &JAPANESE), None);
        }
    }
}

//! What is known about each language dictation offers, in one place. `upstream.json` has the same packs for those who download them.

use crate::rules::JAPANESE;

#[derive(Debug, PartialEq)]
pub struct Language {
    /// As the app's settings and the engine name it.
    pub code: &'static str,
    /// The recogniser file that knows it.
    pub pack: &'static str,
    /// Written with spaces between words.
    pub spaces: bool,
    /// Writing rules its recogniser file leaves out.
    pub rules: &'static [(&'static str, &'static str)],
}

const fn spaced(code: &'static str, pack: &'static str) -> Language {
    Language {
        code,
        pack,
        spaces: true,
        rules: &[],
    }
}

pub static LANGUAGES: [Language; 9] = [
    // Not "en-es-it-pt.tzf", which knows English too: it drops a zero of most round thousands (8,000 as "8,00") and is worse at the rest.
    spaced("en", "en-ru-uk.tzf"),
    spaced("de", "fr-de.tzf"),
    spaced("es", "en-es-it-pt.tzf"),
    spaced("fr", "fr-de.tzf"),
    spaced("it", "en-es-it-pt.tzf"),
    spaced("pl", "pl-cs-sk.tzf"),
    spaced("pt", "en-es-it-pt.tzf"),
    Language {
        code: "ja",
        pack: "ja.tzf",
        spaces: false,
        rules: &JAPANESE,
    },
    Language {
        code: "zh",
        pack: "zh.tzf",
        spaces: false,
        rules: &[],
    },
];

impl Language {
    pub fn find(code: &str) -> Option<&'static Language> {
        LANGUAGES.iter().find(|language| language.code == code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_the_packs_of_upstream_json() {
        let upstream: serde_json::Value =
            serde_json::from_str(include_str!("../upstream.json")).unwrap();
        let packs = upstream["languages"].as_object().unwrap();

        assert_eq!(packs.len(), LANGUAGES.len());

        for language in &LANGUAGES {
            assert_eq!(packs[language.code], language.pack);
            assert!(upstream["models"].get(language.pack).is_some());
        }
    }
}

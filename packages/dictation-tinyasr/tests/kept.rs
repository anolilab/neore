//! The check for left-out speech may add words to the engine's own text and nothing else: no word of it is changed, lost or moved. On recordings with a quiet or fast sentence between others that have the same words, and on phone numbers,
//! amounts, dates, times, versions, serial numbers and spelled letters, in all nine languages.

use std::collections::HashMap;
use std::fs::File;
use std::path::PathBuf;

use dictation_tinyasr::languages::Language;
use dictation_tinyasr::models::Folder;
use dictation_tinyasr::recognize::{Recogniser, WIDE};
use dictation_tinyasr::request::{Request, Spoken};
use dictation_tinyasr::wav;

#[test]
#[ignore = "needs the models and recordings"]
fn keeps_every_word_of_the_engine_alone() {
    let [models, samples] = ["NEORE_DICTATION_MODELS", "NEORE_DICTATION_SAMPLES"].map(|variable| {
        PathBuf::from(std::env::var_os(variable).unwrap_or_else(|| panic!("{variable} is not set")))
    });
    let index: serde_json::Value =
        serde_json::from_reader(File::open(samples.join("index.json")).unwrap()).unwrap();
    let mut by_language: HashMap<&str, Vec<&str>> = HashMap::new();

    for clip in index.as_array().unwrap() {
        let [set, file, language] =
            ["set", "file", "language"].map(|field| clip[field].as_str().unwrap());

        // A few of each language: `guard.py` has them all, on one platform.
        if set == "numbers"
            || (set == "gaps"
                && ["0", "1", "2", "3", "4", "5"]
                    .iter()
                    .any(|number| file.ends_with(&format!("-00{number}.wav"))))
        {
            by_language.entry(language).or_default().push(file);
        }
    }

    assert_eq!(by_language.len(), 9);

    let folder = Folder::new(models);
    let mut repaired = 0;

    for (language, clips) in by_language {
        let request = Request {
            spoken: Spoken::Known(Language::find(language).unwrap()),
            words: Vec::new(),
        };
        let recogniser = Recogniser::new(&folder, &request).unwrap();

        for file in clips {
            let audio = wav::read(&mut File::open(samples.join(file)).unwrap()).unwrap();
            let alone = recogniser
                .engine_alone(audio.clone(), WIDE)
                .unwrap()
                .pieces
                .concat();
            let checked = recogniser.recognise(audio).unwrap();
            let words = checked.pieces.concat();
            let mut rest = words.iter();

            assert!(
                alone.iter().all(|word| rest.any(|other| other == word)),
                "{file}: {alone:?} became {words:?}"
            );
            assert!(
                words.is_sorted_by(|one, other| one.start <= other.start),
                "{file}: {words:?}"
            );

            repaired += checked.repaired;
        }
    }

    // Recordings the engine is never wrong about would show nothing.
    assert!(repaired >= 3, "{repaired} repaired");
}

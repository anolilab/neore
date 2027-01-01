//! The built helper as the app runs it. The tests that recognise speech are ignored by default: they need the models and recordings, which
//! are not in the repository. CI runs them (`.github/workflows/dictation-bench.yml`); here:
//!
//! ```text
//! node fetch.mjs source && node fetch.mjs models /tmp/models && python3 -I ../../tools/dictation-bench/samples.py /tmp/samples
//! NEORE_DICTATION_MODELS=/tmp/models NEORE_DICTATION_SAMPLES=/tmp/samples cargo test --release -- --include-ignored
//! ```
//!
//! `NEORE_DICTATION_BIN` points them at another build of the helper: the one that ships.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};

use common::{request, wav};
use dictation_tinyasr::SAMPLE_RATE;
use dictation_tinyasr::languages::LANGUAGES;

mod common;

fn folder(variable: &str) -> PathBuf {
    std::env::var_os(variable)
        .unwrap_or_else(|| panic!("{variable} is not set"))
        .into()
}

fn models() -> PathBuf {
    folder("NEORE_DICTATION_MODELS")
}

fn sample(name: &str) -> Vec<u8> {
    std::fs::read(folder("NEORE_DICTATION_SAMPLES").join(name)).unwrap()
}

/// The samples of a recording that `samples.py` made, whose header has 44 bytes.
fn samples_of(recording: &[u8]) -> Vec<i16> {
    recording[44..]
        .as_chunks()
        .0
        .iter()
        .map(|sample| i16::from_le_bytes(*sample))
        .collect()
}

/// Nothing may be on stderr: the app logs it.
fn run_in(models: &Path, variables: &[(&str, &str)], input: &[&[u8]]) -> (i32, String) {
    let program = std::env::var_os("NEORE_DICTATION_BIN")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_neore-tinyasr").into());
    let (code, line, log) = common::run(
        Command::new(program)
            .arg(models)
            .envs(variables.iter().copied()),
        input,
    );

    assert_eq!(log, "");
    (code, line)
}

fn recognise(lines: &str, recording: &[u8]) -> String {
    let (code, line) = run_in(&models(), &[], &[&request(lines), recording]);

    assert_eq!(code, 0, "{line}");
    line
}

fn refusal(models: &Path, input: &[&[u8]]) -> String {
    let (code, line) = run_in(models, &[], input);

    assert_eq!(code, 1, "{line}");
    line
}

/// A request to find out which of all nine it is.
fn auto() -> String {
    let candidates: Vec<String> = LANGUAGES
        .iter()
        .map(|language| format!("candidate {}", language.code))
        .collect();

    format!("language auto\n{}", candidates.join("\n"))
}

const NO_SPEECH: &str = r#"{"version":1,"type":"result","language":null,"probability":null,"text":"","segments":[],"repaired":0,"missing":[]}"#;

#[test]
fn refuses_a_request_it_does_not_know_and_a_folder_without_models() {
    let nowhere = Path::new("no-such-folder");

    assert_eq!(
        refusal(nowhere, &[b"RIFF"]),
        r#"{"version":1,"type":"error","code":"request-invalid"}"#
    );
    assert_eq!(
        refusal(nowhere, &[&request("language en"), &wav(&[0; 16])]),
        r#"{"version":1,"type":"error","code":"model-missing"}"#
    );
}

#[test]
#[ignore = "needs the models and recordings"]
fn refuses_a_broken_recording() {
    let whole = sample("ours-01-en.wav");
    let too_long = wav(&vec![0; 601 * SAMPLE_RATE]);

    for (recording, code) in [
        (&whole[..whole.len() / 2], "audio-invalid"),
        (&whole[..20], "audio-invalid"),
        (&[], "audio-invalid"),
        (&too_long, "audio-too-long"),
    ] {
        assert_eq!(
            refusal(&models(), &[&request("language en"), recording]),
            format!(r#"{{"version":1,"type":"error","code":"{code}"}}"#)
        );
    }
}

/// A folder with the files German needs, one of them changed.
fn changed_models(name: &str, change: impl FnOnce(&mut Vec<u8>)) -> PathBuf {
    static FOLDERS: AtomicU32 = AtomicU32::new(0);

    let number = FOLDERS.fetch_add(1, Ordering::Relaxed);
    let folder =
        std::env::temp_dir().join(format!("neore-tinyasr-{}-{number}", std::process::id()));

    std::fs::create_dir_all(&folder).unwrap();

    for file in ["fr-de.tzf", "tinylid.bin", "silero_vad.onnx"] {
        std::fs::copy(models().join(file), folder.join(file)).unwrap();
    }

    let mut bytes = std::fs::read(folder.join(name)).unwrap();

    change(&mut bytes);
    std::fs::write(folder.join(name), bytes).unwrap();
    folder
}

#[test]
#[ignore = "needs the models and recordings"]
fn refuses_a_damaged_model_and_does_not_call_it_silence() {
    let recording = sample("ours-04-de.wav");

    for name in ["fr-de.tzf", "tinylid.bin", "silero_vad.onnx"] {
        // One wrong bit in the weights, which the engine itself does not notice.
        let flipped: fn(&mut Vec<u8>) = |bytes| {
            let middle = bytes.len() / 2;

            bytes[middle] ^= 1;
        };
        let cut: fn(&mut Vec<u8>) = |bytes| bytes.truncate(bytes.len() / 2);

        for change in [flipped, cut] {
            let folder = changed_models(name, change);
            let line = refusal(&folder, &[&request("language de"), &recording]);

            std::fs::remove_dir_all(&folder).unwrap();
            assert_eq!(
                line, r#"{"version":1,"type":"error","code":"model-damaged"}"#,
                "{name}"
            );
        }
    }
}

#[test]
#[ignore = "needs the models and recordings"]
fn chooses_among_the_candidates_and_says_when_a_pack_of_theirs_is_not_there() {
    let folder = changed_models("tinylid.bin", |_| {});
    let recording = sample("ours-04-de.wav");
    let (code, line) = run_in(
        &folder,
        &[],
        &[
            &request("language auto\ncandidate fr\ncandidate de"),
            &recording,
        ],
    );
    let missing = refusal(
        &folder,
        &[
            &request("language auto\ncandidate de\ncandidate pl"),
            &recording,
        ],
    );

    std::fs::remove_dir_all(&folder).unwrap();
    assert!(code == 0 && line.contains(r#""language":"de""#), "{line}");
    assert_eq!(
        missing,
        r#"{"version":1,"type":"error","code":"model-missing"}"#
    );
}

#[test]
#[ignore = "needs the models and recordings"]
fn writes_nothing_for_silence_and_noise() {
    let seconds = 5 * SAMPLE_RATE;
    // A linear congruential generator: the same noise on every platform.
    let mut state = 1u32;
    let noise: Vec<i16> = (0..seconds)
        .map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 16) as i16 / 16
        })
        .collect();
    let hum: Vec<i16> = (0..seconds)
        .map(|at| {
            ((at as f32 * 50.0 * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * 3000.0) as i16
        })
        .collect();

    for recording in [vec![], vec![0; seconds], noise, hum] {
        for language in [auto(), "language en".into(), "language ja".into()] {
            assert_eq!(
                recognise(&format!("{language}\nword Kubernetes"), &wav(&recording)),
                NO_SPEECH
            );
        }
    }
}

#[test]
#[ignore = "needs the models and recordings"]
fn finds_the_language_and_the_words_of_all_nine() {
    for (recording, language, words) in [
        ("ours-01-en.wav", "en", "expired token"),
        ("ours-04-de.wav", "de", "Warteschlange"),
        ("ours-06-es.wav", "es", "solicitud de cambios"),
        ("ours-07-fr.wav", "fr", "date de création"),
        ("ours-10-it.wav", "it", "integrazione continua"),
        ("ours-12-pl.wav", "pl", "zmiennej środowiskowej"),
        ("ours-14-pt.wav", "pt", "resumo curto"),
        ("ours-16-ja.wav", "ja", "昨日の変更点"),
        ("ours-18-zh.wav", "zh", "没有测试的模块"),
    ] {
        let line = recognise(&auto(), &sample(recording));

        assert!(
            line.contains(&format!(r#""language":"{language}""#)) && line.contains(words),
            "{line}"
        );
    }
}

#[test]
#[ignore = "needs the models and recordings"]
fn never_loses_a_single_word_without_saying_so() {
    // The engine alone writes nothing for some of these.
    for (recording, language, words) in [
        ("short-01-en.wav", "en", "Stop"),
        ("short-15-de.wav", "de", "Weiter"),
        ("short-24-es.wav", "es", "Cancelar"),
        ("short-34-fr.wav", "fr", "Annul"),
    ] {
        let line = recognise(&format!("language {language}"), &sample(recording));

        assert!(
            line.contains(words) && line.contains(r#""repaired":1,"missing":[]"#),
            "{line}"
        );
    }
}

#[test]
#[ignore = "needs the models and recordings"]
fn takes_the_fallback_when_the_language_cannot_be_told() {
    // 0.3 s of German, which the detection takes for English.
    let whole = sample("ours-04-de.wav");
    let start: Vec<i16> = samples_of(&whole)
        .into_iter()
        .take(SAMPLE_RATE * 3 / 10)
        .collect();
    let recording = wav(&start);

    assert!(recognise(&auto(), &recording).contains(r#""language":"en""#));
    assert!(
        recognise(&format!("{}\nfallback de", auto()), &recording).contains(r#""language":"de""#)
    );
}

#[test]
#[ignore = "needs the models and recordings"]
fn spells_the_persons_own_words() {
    let recording = sample("fast-01-en.wav");
    let line = recognise(
        "language en\nword Vitest\nword oxlint\nword Lunora",
        &recording,
    );

    assert!(!recognise("language en", &recording).contains("Lunora"));
    assert!(line.contains("Vitest") && line.contains("Lunora"), "{line}");
}

#[test]
#[ignore = "needs the models and recordings"]
fn finds_the_words_of_a_recording_that_begins_inside_a_sentence() {
    // The engine alone writes nothing for these: a voice that starts at once is one it can miss.
    for (recording, words) in [
        ("fleurs-pl-07.wav", "ciemna materia"),
        ("fleurs-pl-20.wav", "jedno państwo"),
        ("fleurs-pl-22.wav", "pobliżu akcji"),
    ] {
        let whole = sample(recording);
        let begun: Vec<i16> = samples_of(&whole)
            .into_iter()
            .skip(SAMPLE_RATE * 3 / 2)
            .collect();
        let line = recognise("language pl", &wav(&begun));

        assert!(
            line.contains(words) && line.contains(r#""repaired":1,"missing":[]"#),
            "{line}"
        );
    }
}

#[test]
#[cfg(target_arch = "x86_64")]
#[ignore = "needs the models and recordings"]
fn reads_the_same_on_a_processor_without_avx2() {
    let recording = sample("ours-01-en.wav");

    // Renamed, it would change nothing, and this would test the processor it runs on.
    assert!(include_str!("../vendor/tinyasr/src/kernels.rs").contains("TINYASR_X86"));

    for level in ["sse2", "avx"] {
        let (code, line) = run_in(
            &models(),
            &[("TINYASR_X86", level)],
            &[&request("language en"), &recording],
        );

        assert!(
            code == 0 && line.contains("expired token"),
            "{level}: {line}"
        );
    }
}

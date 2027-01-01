//! The speech helper of on-device dictation: a process of its own, so a crash in it cannot take the app down.
//!
//! In on stdin: a request (`request`) and one recording as a WAV (`wav`). Out on stdout: one line of JSON (`reply`). It opens the model
//! files in the folder named on its command line and nothing else, has no network code, and writes no text or audio to stderr.

pub mod cover;
pub mod languages;
pub mod models;
pub mod place;
pub mod program;
pub mod recognize;
pub mod reply;
pub mod request;
pub mod rules;
pub mod wav;

/// Samples per second of all audio here (mono).
pub const SAMPLE_RATE: usize = tinyasr::SAMPLE_RATE as usize;

/// Why there is no text. The caller gets the code alone: no message of the engine, which could quote what was said.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// The request is not one of this version, or is over a limit.
    Request,
    /// The recording is not a whole 16 kHz mono 16-bit WAV.
    Audio,
    /// The recording is longer than ten minutes.
    AudioTooLong,
    /// A model file is not in the folder: the language's pack was not downloaded.
    ModelMissing,
    /// A model file is not the pinned one, or cannot be read.
    ModelDamaged,
    /// The engine failed on this recording.
    Engine,
    /// The engine took too long.
    Timeout,
}

impl Failure {
    pub fn code(self) -> &'static str {
        match self {
            Failure::Request => "request-invalid",
            Failure::Audio => "audio-invalid",
            Failure::AudioTooLong => "audio-too-long",
            Failure::ModelMissing => "model-missing",
            Failure::ModelDamaged => "model-damaged",
            Failure::Engine => "engine-failed",
            Failure::Timeout => "timed-out",
        }
    }
}

//! The model files in the folder the caller names. Each is compared with the SHA-256 it was downloaded by before it is used: the engine
//! takes a file with some wrong bits for a good one, and then hears no speech in a recording or writes wrong words.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tinyasr::{Files, Models, lid};

use crate::Failure;
use crate::languages::Language;
use crate::rules::with_rules;

struct Pin {
    name: &'static str,
    bytes: u64,
    sha256: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/pins.rs"));

const LISTENER: &str = "tinylid.bin";
const VOICE: &str = "silero_vad.onnx";
/// More threads than this gain nothing on a clip of a few seconds.
const MAX_THREADS: usize = 4;

pub struct Folder {
    path: PathBuf,
    threads: usize,
}

impl Folder {
    pub fn new(path: impl AsRef<Path>) -> Folder {
        let threads = std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(MAX_THREADS);

        Folder {
            path: path.as_ref().to_owned(),
            threads,
        }
    }

    /// Before the audio is there: a pack that was not downloaded is found now and not when somebody has spoken its language.
    pub fn has(&self, language: &Language) -> Result<(), Failure> {
        std::fs::metadata(self.path.join(language.pack))
            .map(|_| ())
            .map_err(failure)
    }

    fn read(&self, name: &str) -> Result<Vec<u8>, Failure> {
        let pin = PINS
            .iter()
            .find(|pin| pin.name == name)
            .ok_or(Failure::ModelDamaged)?;
        let path = self.path.join(name);

        // Not read before its size is known to be right: whatever else is there can be of any size.
        if std::fs::metadata(&path).map_err(failure)?.len() != pin.bytes {
            return Err(Failure::ModelDamaged);
        }

        let bytes = std::fs::read(&path).map_err(failure)?;
        let sha256: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();

        if sha256 == pin.sha256 {
            Ok(bytes)
        } else {
            Err(Failure::ModelDamaged)
        }
    }

    /// What tells speech from other sound, and one language from another.
    pub fn listener(&self) -> Result<lid::Model, Failure> {
        let mut model =
            lid::Model::from_bytes(&self.read(LISTENER)?).map_err(|_| Failure::ModelDamaged)?;

        model
            .set_vad(&self.read(VOICE)?)
            .map_err(|_| Failure::ModelDamaged)?;
        model.set_threads(self.threads);
        Ok(model)
    }

    pub fn recogniser(&self, language: &Language) -> Result<Models, Failure> {
        let (mut asr, vad) = (self.read(language.pack)?, self.read(VOICE)?);

        if !language.rules.is_empty() {
            asr = with_rules(asr, language.rules).ok_or(Failure::ModelDamaged)?;
        }

        let mut models = Models::load(Files {
            asr: &asr,
            vad: &vad,
        })
        .map_err(|_| Failure::ModelDamaged)?;

        models.set_threads(self.threads);
        Ok(models)
    }
}

fn failure(error: std::io::Error) -> Failure {
    if error.kind() == ErrorKind::NotFound {
        Failure::ModelMissing
    } else {
        Failure::ModelDamaged
    }
}

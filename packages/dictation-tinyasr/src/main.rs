//! `neore-tinyasr <models folder>`: see `request` for stdin and `reply` for stdout.

use dictation_tinyasr::models::Folder;
use dictation_tinyasr::program::{serve, usual_limit};
use dictation_tinyasr::recognize::Recogniser;

fn main() {
    serve("neore-tinyasr", usual_limit, |folder, request, audio| {
        let folder = Folder::new(folder);
        let recogniser = Recogniser::new(&folder, request)?;

        recogniser.recognise(audio()?)
    });
}

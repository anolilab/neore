//! The program around the recognition: `<name> <models folder>`. Exit code 0 with a result, 1 with an error, 2 when it was called wrongly.

use std::io::Write;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::time::Duration;

use crate::recognize::Text;
use crate::request::{self, Request};
use crate::{Failure, SAMPLE_RATE, reply, wav};

/// The time for the text of up to a minute of audio, and what each second past it adds. Less than the app waits (`recognizer.ts`;
/// `helper.limits.test.ts` there compares them), or it would end this process before the answer is out.
const MINUTE_LIMIT_SECONDS: u64 = 100;
const LIMIT_PER_SECOND: u64 = 4;

/// Reads the recording and starts the clock. To be called when the models are loaded: the request can come before the recording ends.
pub type Audio<'a> = &'a mut dyn FnMut() -> Result<Vec<f32>, Failure>;

/// How long the text of so many samples may take.
pub fn usual_limit(samples: usize) -> Duration {
    Duration::from_secs(
        MINUTE_LIMIT_SECONDS + LIMIT_PER_SECOND * (samples / SAMPLE_RATE).saturating_sub(60) as u64,
    )
}

/// Answers the one request on stdin with what `recognise` makes of it, and ends the process.
pub fn serve(
    name: &'static str,
    limit: fn(usize) -> Duration,
    recognise: impl FnOnce(&Path, &Request, Audio) -> Result<Text, Failure>,
) -> ! {
    // The default hook prints the panic's message, which can hold a piece of the text.
    std::panic::set_hook(Box::new(move |panic| {
        if let Some(place) = panic.location() {
            eprintln!("{name}: failed at {}:{}", place.file(), place.line());
        }
    }));

    let mut arguments = std::env::args_os().skip(1);

    let (Some(folder), None) = (arguments.next(), arguments.next()) else {
        eprintln!("usage: {name} <models folder>");
        std::process::exit(2);
    };

    let mut input = std::io::BufReader::new(std::io::stdin().lock());
    let run = || {
        let request = request::read(&mut input)?;

        recognise(Path::new(&folder), &request, &mut || {
            let audio = wav::read(&mut input)?;

            end_after(limit(audio.len()));
            Ok(audio)
        })
    };

    match catch_unwind(AssertUnwindSafe(run)).unwrap_or(Err(Failure::Engine)) {
        Ok(text) => answer(&reply::result(&text), 0),
        Err(failure) => answer(&reply::error(failure), 1),
    }
}

fn answer(line: &str, code: i32) -> ! {
    let mut out = std::io::stdout().lock();
    let written = writeln!(out, "{line}").and_then(|()| out.flush());

    std::process::exit(if written.is_ok() { code } else { 1 });
}

/// The engine has no limit of its own.
fn end_after(limit: Duration) {
    std::thread::spawn(move || {
        std::thread::sleep(limit);
        answer(&reply::error(Failure::Timeout), 1);
    });
}

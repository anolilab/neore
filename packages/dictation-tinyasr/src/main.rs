//! `neore-tinyasr <models folder>`: see `request` for stdin and `reply` for stdout. Exit code 0 with a result, 1 with an error.

use std::io::{Read, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Duration;

use dictation_tinyasr::models::Folder;
use dictation_tinyasr::recognize::Recogniser;
use dictation_tinyasr::{Failure, SAMPLE_RATE, reply, request, wav};

/// The time for the text of up to a minute of audio, and what each second past it adds. Less than the app waits (`recognizer.ts`;
/// `helper.limits.test.ts` there compares them), or it would end this process before the answer is out.
const MINUTE_LIMIT_SECONDS: u64 = 100;
const LIMIT_PER_SECOND: u64 = 4;

fn run(folder: &Folder, input: &mut impl Read) -> Result<String, Failure> {
    let request = request::read(input)?;
    let recogniser = Recogniser::new(folder, &request)?;
    let audio = wav::read(input)?;

    end_after(Duration::from_secs(
        MINUTE_LIMIT_SECONDS
            + LIMIT_PER_SECOND * (audio.len() / SAMPLE_RATE).saturating_sub(60) as u64,
    ));
    recogniser.recognise(audio).map(|text| reply::result(&text))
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

fn main() {
    // The default hook prints the panic's message, which can hold a piece of the text.
    std::panic::set_hook(Box::new(|panic| {
        if let Some(place) = panic.location() {
            eprintln!("neore-tinyasr: failed at {}:{}", place.file(), place.line());
        }
    }));

    let mut arguments = std::env::args_os().skip(1);

    let (Some(folder), None) = (arguments.next(), arguments.next()) else {
        eprintln!("usage: neore-tinyasr <models folder>");
        std::process::exit(2);
    };

    let folder = Folder::new(folder);
    let mut input = std::io::BufReader::new(std::io::stdin().lock());

    match catch_unwind(AssertUnwindSafe(|| run(&folder, &mut input)))
        .unwrap_or(Err(Failure::Engine))
    {
        Ok(line) => answer(&line, 0),
        Err(failure) => answer(&reply::error(failure), 1),
    }
}

//! What the program does when the engine hangs or fails, without an engine: this test starts itself as a helper that does one of the two.
//! Without the usual harness, which would write to the helper's stdout.

use std::process::Command;
use std::time::Duration;

use common::{request, run, wav};
use dictation_tinyasr::program::{serve, usual_limit};

mod common;

const HANGS: &str = "hangs";
const FAILS: &str = "fails";

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some(HANGS) => serve(
            "helper",
            |_| Duration::from_millis(50),
            |_, _, audio| {
                audio()?;
                std::thread::sleep(Duration::from_secs(60));
                unreachable!("the limit ends the process")
            },
        ),
        Some(FAILS) => serve("helper", usual_limit, |_, request, audio| {
            panic!("{:?} said in {} samples", request.words[0], audio()?.len())
        }),
        _ => check(),
    }
}

fn check() {
    let answer = |way: &str| {
        run(
            Command::new(std::env::current_exe().unwrap()).arg(way),
            &[&request("language en\nword secret"), &wav(&[1; 16])],
        )
    };

    assert_eq!(
        answer(HANGS),
        (
            1,
            r#"{"version":1,"type":"error","code":"timed-out"}"#.into(),
            String::new()
        )
    );

    let (code, line, log) = answer(FAILS);

    assert_eq!(
        (code, line.as_str()),
        (1, r#"{"version":1,"type":"error","code":"engine-failed"}"#)
    );
    // The app logs this: the place, and nothing of what was said.
    assert!(
        log.starts_with("helper: failed at ") && !log.contains("secret") && !log.contains("said"),
        "{log}"
    );

    let seconds = |samples: usize| usual_limit(samples * dictation_tinyasr::SAMPLE_RATE).as_secs();

    assert_eq!([0, 60, 61, 600].map(seconds), [100, 100, 104, 2260]);
    println!(
        "the program ends a helper that hangs, and keeps the text of one that fails to itself"
    );
}

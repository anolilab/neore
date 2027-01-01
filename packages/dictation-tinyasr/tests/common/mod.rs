//! Runs a program that speaks the helper's format, as the app does.

use std::io::Write;
use std::process::{Command, Stdio};

use dictation_tinyasr::SAMPLE_RATE;

pub fn request(lines: &str) -> Vec<u8> {
    format!("neore-dictation 1\n{lines}\n\n").into_bytes()
}

pub fn wav(samples: &[i16]) -> Vec<u8> {
    let bytes = samples.len() as u32 * 2;
    let rate = SAMPLE_RATE as u32;
    let mut out = b"RIFF".to_vec();

    out.extend((36 + bytes).to_le_bytes());
    out.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    out.extend(rate.to_le_bytes());
    out.extend((rate * 2).to_le_bytes());
    out.extend(b"\x02\0\x10\0data");
    out.extend(bytes.to_le_bytes());
    out.extend(samples.iter().flat_map(|sample| sample.to_le_bytes()));
    out
}

/// The exit code, the one line on stdout, and what is on stderr.
pub fn run(program: &mut Command, input: &[&[u8]]) -> (i32, String, String) {
    let mut helper = program
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = helper.stdin.take().unwrap();

    for part in input {
        // A helper that has refused the input no longer reads.
        let _ = stdin.write_all(part);
    }

    drop(stdin);

    let output = helper.wait_with_output().unwrap();
    let line = String::from_utf8(output.stdout).unwrap();

    assert_eq!(line.matches('\n').count(), 1, "{line}");
    (
        output.status.code().unwrap(),
        line.trim_end().to_owned(),
        String::from_utf8(output.stderr).unwrap(),
    )
}

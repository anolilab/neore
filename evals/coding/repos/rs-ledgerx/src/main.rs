use std::process::ExitCode;

use ledgerx::cli::{run, Context};
use ledgerx::dates::Date;

fn today() -> Date {
    // Days since the epoch from the clock, turned into a calendar date.
    let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    Date::new(1970, 1, 1).expect("the epoch is a date").plus_days((seconds / 86_400) as i64)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env = |name: &str| std::env::var(name).ok();
    match run(&Context { args: &args, env: &env, today: today() }) {
        Ok(output) => {
            print!("{output}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("ledgerx: {error}");
            ExitCode::FAILURE
        }
    }
}

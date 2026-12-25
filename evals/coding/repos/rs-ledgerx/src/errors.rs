//! The error type every fallible function of the crate returns.
use std::fmt;

/// What can go wrong reading or checking a journal, or running a command.
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// The text of a journal or settings file could not be read; `line` counts from 1.
    Parse { line: usize, message: String },
    /// A transaction does not balance, or mixes currencies.
    Unbalanced { date: String, payee: String, detail: String },
    /// A command-line argument or a query is not valid.
    Usage(String),
    /// A settings key or value is not valid.
    Config(String),
    /// Reading or writing a file failed.
    Io(String),
    /// A strict check found a problem.
    Strict(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Parse { line, message } => write!(f, "line {line}: {message}"),
            Error::Unbalanced { date, payee, detail } => write!(f, "transaction {date} {payee}: {detail}"),
            Error::Usage(message) => write!(f, "usage: {message}"),
            Error::Config(message) => write!(f, "settings: {message}"),
            Error::Io(message) => write!(f, "io: {message}"),
            Error::Strict(message) => write!(f, "strict: {message}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Error::Io(error.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

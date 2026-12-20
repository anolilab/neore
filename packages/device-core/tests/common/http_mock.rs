//! The request a fake HTTP server reads, shared by the tests of every feature that talks to one.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read};
use std::net::TcpStream;

use serde_json::Value;

/// One request the fake server saw.
#[derive(Clone, Debug)]
pub struct Request {
    /// `POST /v1/messages HTTP/1.1`
    pub first_line: String,
    pub headers: Vec<(String, String)>,
    /// The JSON body, or `Null` when there was none or it is not JSON.
    pub body: Value,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        let found = self
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name));

        found.map(|(_, value)| value.as_str())
    }
}

pub fn read_request(stream: &TcpStream) -> Request {
    let mut reader = BufReader::new(stream);
    let mut first_line = String::new();

    reader.read_line(&mut first_line).unwrap();

    let mut headers = Vec::new();

    loop {
        let mut line = String::new();

        if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim_end().is_empty() {
            break;
        }

        if let Some((key, value)) = line.split_once(':') {
            headers.push((key.trim().to_owned(), value.trim().to_owned()));
        }
    }

    let mut request = Request {
        first_line: first_line.trim_end().to_owned(),
        headers,
        body: Value::Null,
    };
    let length = request
        .header("content-length")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];

    reader.read_exact(&mut body).unwrap();
    request.body = serde_json::from_slice(&body).unwrap_or(Value::Null);
    request
}

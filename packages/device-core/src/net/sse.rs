//! A server-sent event stream, read one event at a time.
//!
//! The one reader of both users of a stream: the MCP bridge and the agent's model calls. A line ends in CR, LF or CRLF
//! (the LF after a CR is skipped when the next line is read, so a stream that pauses after the CR is not waited on), a
//! byte order mark opens a line without being part of it, and an event the stream ends in the middle of is dropped, as
//! the format says. A server that never ends a line, an event or the stream cannot grow this process without bound.

use std::io::{self, BufRead};

/// What one stream may hold.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// One line.
    pub line: usize,
    /// The `event` and `data` lines of one event together.
    pub event: usize,
    /// Everything read from the stream.
    pub stream: u64,
}

/// One event: its `event:` name (empty when there is none) and its `data:` lines joined by newlines.
pub struct Event {
    pub name: String,
    pub data: String,
}

pub struct Events<R> {
    reader: R,
    limits: Limits,
    after_cr: bool,
    read: u64,
}

fn too_large(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, format!("{what} was too large"))
}

impl<R: BufRead> Events<R> {
    pub fn new(reader: R, limits: Limits) -> Self {
        Events {
            reader,
            limits,
            after_cr: false,
            read: 0,
        }
    }

    /// The next line, or `None` at the end of the stream.
    fn line(&mut self) -> io::Result<Option<Vec<u8>>> {
        let mut line = Vec::new();

        loop {
            let buffer = self.reader.fill_buf()?;

            if buffer.is_empty() {
                return Ok((!line.is_empty()).then_some(line));
            }

            if std::mem::take(&mut self.after_cr) && buffer[0] == b'\n' {
                self.reader.consume(1);
                continue;
            }

            let end = buffer.iter().position(|byte| matches!(byte, b'\r' | b'\n'));
            let kept = end.unwrap_or(buffer.len());
            let consumed = end.map_or(kept, |end| end + 1);

            if line.len() + kept > self.limits.line {
                return Err(too_large("a line of the stream"));
            }

            self.read += consumed as u64;

            if self.read > self.limits.stream {
                return Err(too_large("the stream"));
            }

            line.extend_from_slice(&buffer[..kept]);
            self.after_cr = end.is_some_and(|end| buffer[end] == b'\r');
            self.reader.consume(consumed);

            if end.is_some() {
                return Ok(Some(line));
            }
        }
    }

    /// The next event, or `None` at the end of the stream. Comments and fields other than `event` and `data` are skipped.
    pub fn next_event(&mut self) -> io::Result<Option<Event>> {
        let (mut name, mut data, mut any) = (String::new(), String::new(), false);

        while let Some(line) = self.line()? {
            let line = String::from_utf8_lossy(&line);
            let line = line.strip_prefix('\u{feff}').unwrap_or(&line);

            if line.is_empty() {
                if any {
                    return Ok(Some(Event { name, data }));
                }

                continue;
            }

            let (field, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);

            match field {
                "event" => {
                    name = value.to_owned();
                    any = true;
                }
                "data" => {
                    if any && !data.is_empty() {
                        data.push('\n');
                    }

                    data.push_str(value);
                    any = true;
                }
                _ => {}
            }

            if name.len() + data.len() > self.limits.event {
                return Err(too_large("an event"));
            }
        }

        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        line: 64,
        event: 128,
        stream: 1024,
    };

    fn events(text: &str, limits: Limits) -> Events<io::Cursor<Vec<u8>>> {
        Events::new(io::Cursor::new(text.as_bytes().to_vec()), limits)
    }

    #[test]
    fn events_split_on_blank_lines_and_join_data_lines() {
        let mut stream = events(
            ": ping\nevent: a\ndata: one\ndata: two\n\r\ndata: {\"x\":1}\n\n",
            LIMITS,
        );
        let first = stream.next_event().unwrap().unwrap();
        let second = stream.next_event().unwrap().unwrap();

        assert_eq!(
            (first.name.as_str(), first.data.as_str()),
            ("a", "one\ntwo")
        );
        assert_eq!(
            (second.name.as_str(), second.data.as_str()),
            ("", "{\"x\":1}")
        );
        assert!(stream.next_event().unwrap().is_none());
    }

    #[test]
    fn a_line_may_end_in_a_bare_cr_and_a_byte_order_mark_is_not_part_of_the_line() {
        let mut stream = events("\u{feff}data: a\rdata: b\r\r\ndata: c\r\n\r\n", LIMITS);

        assert_eq!(stream.next_event().unwrap().unwrap().data, "a\nb");
        assert_eq!(stream.next_event().unwrap().unwrap().data, "c");
    }

    #[test]
    fn an_event_the_stream_ends_in_the_middle_of_is_dropped() {
        let mut stream = events("data: whole\n\ndata: tail", LIMITS);

        assert_eq!(stream.next_event().unwrap().unwrap().data, "whole");
        assert!(stream.next_event().unwrap().is_none());
    }

    #[test]
    fn a_line_an_event_and_a_stream_have_their_limits() {
        let long = "x".repeat(65);

        assert!(events(&format!("data: {long}"), LIMITS)
            .next_event()
            .is_err());
        // Many lines that each fit make an event that does not.
        let lines = "data: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n".repeat(4);

        assert!(events(&lines, LIMITS).next_event().is_err());

        let small = Limits {
            stream: 40,
            ..LIMITS
        };
        let mut stream = events(&"data: a\n\n".repeat(10), small);

        assert!(std::iter::from_fn(|| stream.next_event().transpose()).any(|event| event.is_err()));
    }
}

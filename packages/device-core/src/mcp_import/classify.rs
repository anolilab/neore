//! Sorting one parsed server: command or remote, what is wrong with it, and the address if it may be offered.

use std::fs::File;

use super::address::{classify_url, reserved};
use super::parse::{parse_file, Form, PathShape, RawEntry, Shape, Tag, Text};
use super::{note, Dialect, Entry, Issue, Kind, Protocol, ToolFile};

enum Want<'a> {
    Command,
    Remote(Protocol, Option<&'a Text>),
}

fn transport<'a>(tool: &ToolFile, raw: &'a RawEntry) -> Result<Want<'a>, Issue> {
    let command = raw.command.is_some();

    match tool.dialect {
        Dialect::Gemini => match (raw.url.as_ref(), raw.http_url.as_ref(), command) {
            (None, None, true) => Ok(Want::Command),
            (Some(url), None, false) => Ok(Want::Remote(Protocol::Sse, Some(url))),
            (None, Some(url), false) => Ok(Want::Remote(Protocol::Http, Some(url))),
            (None, None, false) => Err(Issue::NoTransport),
            _ => Err(Issue::AmbiguousTransport),
        },
        Dialect::Windsurf => match (raw.server_url.as_ref(), raw.url.as_ref(), command) {
            (None, None, true) => Ok(Want::Command),
            (Some(url), None, false) | (None, Some(url), false) => {
                Ok(Want::Remote(Protocol::Http, Some(url)))
            }
            (None, None, false) => Err(Issue::NoTransport),
            _ => Err(Issue::AmbiguousTransport),
        },
        Dialect::Claude | Dialect::Cursor | Dialect::VsCode => {
            let url = raw.url.as_ref();
            let tag = raw.kind.as_ref().map(|shape| shape.tag);
            let remote = |protocol| match (url, command) {
                (Some(url), false) => Ok(Want::Remote(protocol, Some(url))),
                (None, false) => Err(Issue::NoTransport),
                _ => Err(Issue::AmbiguousTransport),
            };

            match tag {
                Some(Tag::Other) => Err(Issue::UnknownType),
                Some(Tag::Stdio) => match (command, url) {
                    (true, None) => Ok(Want::Command),
                    (false, None) => Err(Issue::NoTransport),
                    _ => Err(Issue::AmbiguousTransport),
                },
                Some(Tag::Http) => remote(Protocol::Http),
                Some(Tag::Sse) => remote(Protocol::Sse),
                None => match (tool.dialect, command, url) {
                    (Dialect::VsCode, ..) => Err(Issue::UnknownType),
                    (_, true, None) => Ok(Want::Command),
                    (Dialect::Cursor, false, Some(_)) => remote(Protocol::Http),
                    (Dialect::Claude, false, Some(_)) => Err(Issue::UnknownType),
                    (_, false, None) => Err(Issue::NoTransport),
                    _ => Err(Issue::AmbiguousTransport),
                },
            }
        }
    }
}

fn note_references(issues: &mut Vec<Issue>, shape: &Shape) {
    if shape.var {
        note(issues, Issue::VarReference);
    }

    if shape.input {
        note(issues, Issue::InputsReference);
    }
}

fn classify(
    tool: &ToolFile,
    id: String,
    name: &str,
    raw: &RawEntry,
    taken: &mut Vec<String>,
) -> Entry {
    let mut issues = Vec::new();
    let mut entry = Entry {
        id,
        name: name.to_owned(),
        kind: Kind::Unknown,
        protocol: None,
        url: None,
        header_names: Vec::new(),
        env_names: Vec::new(),
        issues: Vec::new(),
    };

    if name.is_empty() {
        note(&mut issues, Issue::BadName);
    } else if reserved(name) {
        note(&mut issues, Issue::ReservedName);
    } else if taken.iter().any(|earlier| earlier == name) {
        note(&mut issues, Issue::DuplicateName);
    } else {
        taken.push(name.to_owned());
    }

    let mut url = None;

    match transport(tool, raw) {
        Err(issue) => note(&mut issues, issue),
        Ok(Want::Command) => {
            entry.kind = Kind::Command;

            match raw.command.as_ref() {
                Some(command) if command.form == Form::Text && !command.empty => {
                    if command.path == PathShape::Relative {
                        note(&mut issues, Issue::RelativeCommand);
                    }

                    note_references(&mut issues, command);
                }
                _ => note(&mut issues, Issue::BadCommand),
            }

            if let Some(args) = &raw.args {
                note_references(&mut issues, args);
            }

            if raw.cwd.is_some() {
                note(&mut issues, Issue::Cwd);
            }

            if let Some(env) = &raw.env {
                entry.env_names = env.names.clone();

                if env.var {
                    note(&mut issues, Issue::EnvVarReference);
                }

                if env.input {
                    note(&mut issues, Issue::InputsReference);
                }
            }
        }
        Ok(Want::Remote(protocol, text)) => {
            entry.kind = Kind::Remote;
            entry.protocol = Some(protocol);

            match text.and_then(|text| text.0.as_deref()) {
                Some(text) => match classify_url(text) {
                    Ok(address) => url = Some(address),
                    Err(found) => found.into_iter().for_each(|issue| note(&mut issues, issue)),
                },
                None => note(&mut issues, Issue::BadAddress),
            }

            if let Some(headers) = &raw.headers {
                entry.header_names = headers.names.clone();

                if headers.input {
                    note(&mut issues, Issue::InputsReference);
                }
            }
        }
    }

    let skipped = issues.iter().any(|issue| *issue != Issue::EnvVarReference);

    entry.url = url.filter(|_| !skipped);
    entry.issues = issues;

    entry
}

/// Reads the open file and sorts its servers. The hash is SHA-256 of the file.
pub(super) fn read_entries(
    tool: &'static ToolFile,
    handle: File,
) -> Result<(String, Vec<Entry>), &'static str> {
    let (hash, servers) = parse_file(tool, handle)?;
    let mut taken: Vec<String> = Vec::new();
    let entries = servers
        .iter()
        .enumerate()
        .map(|(index, (name, raw))| classify(tool, index.to_string(), name, raw, &mut taken))
        .collect();

    Ok((hash, entries))
}

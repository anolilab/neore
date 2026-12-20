//! The streaming parse of one config file: a closed set of keys, values inspected as they pass and dropped.

use std::cell::Cell;
use std::fmt;
use std::fs::File;
use std::io::{self, BufReader, Read};

use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};

use crate::hmac::to_hex;

use super::address::clean_name;
use super::{
    ToolFile, DUPLICATE_KEY, MAX_ENTRIES, MAX_FILE_BYTES, MAX_URL_BYTES, NOT_VALID, TOO_LARGE,
    TOO_MANY,
};

const MAX_LISTED_NAMES: usize = 100;

/// How a command string starts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum PathShape {
    #[default]
    Bare,
    Absolute,
    Relative,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Tag {
    #[default]
    Other,
    Stdio,
    Http,
    Sse,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Form {
    #[default]
    Other,
    Text,
    List,
    Map,
}

/// What a JSON value looked like. The value itself is never kept: only whether it is text, a list or a map, whether
/// text holds `${...}`, and (for a map, one level deep) the cleaned key names.
#[derive(Debug, Default)]
pub(super) struct Shape {
    pub(super) form: Form,
    pub(super) empty: bool,
    pub(super) var: bool,
    pub(super) input: bool,
    pub(super) path: PathShape,
    pub(super) tag: Tag,
    pub(super) names: Vec<String>,
}

struct ShapeVisitor {
    deep: bool,
}

struct ShapeSeed {
    deep: bool,
}

impl<'de> DeserializeSeed<'de> for ShapeSeed {
    type Value = Shape;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Shape, D::Error> {
        deserializer.deserialize_any(ShapeVisitor { deep: self.deep })
    }
}

impl<'de> Deserialize<'de> for Shape {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Shape, D::Error> {
        deserializer.deserialize_any(ShapeVisitor { deep: true })
    }
}

/// Whether `text` holds a variable reference the tool would expand (`${NAME}`, or a bare `$NAME`, which Gemini CLI
/// expands in `env`), and whether it holds a `${input:...}` prompt.
pub(super) fn references(text: &str) -> (bool, bool) {
    let mut var = false;
    let mut input = false;

    for (at, _) in text.match_indices('$') {
        let rest = &text[at + 1..];

        if let Some(braced) = rest.strip_prefix('{') {
            if braced.starts_with("input:") {
                input = true;
            } else {
                var = true;
            }
        } else if rest
            .chars()
            .next()
            .is_some_and(|next| next.is_ascii_alphabetic() || next == '_')
        {
            var = true;
        }
    }

    (var, input)
}

impl<'de> Visitor<'de> for ShapeVisitor {
    type Value = Shape;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a value")
    }

    fn visit_str<E: de::Error>(self, text: &str) -> Result<Shape, E> {
        let (var, input) = references(text);
        let path = if text.starts_with('/') {
            PathShape::Absolute
        } else if text.contains(['/', '\\']) || text.starts_with(['.', '~']) {
            PathShape::Relative
        } else {
            PathShape::Bare
        };
        let tag = match text.to_ascii_lowercase().as_str() {
            "stdio" => Tag::Stdio,
            "http" | "streamable-http" => Tag::Http,
            "sse" => Tag::Sse,
            _ => Tag::Other,
        };

        Ok(Shape {
            form: Form::Text,
            empty: text.trim().is_empty(),
            var,
            input,
            path,
            tag,
            names: Vec::new(),
        })
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Shape, E> {
        Ok(Shape::default())
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Shape, E> {
        Ok(Shape::default())
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Shape, E> {
        Ok(Shape::default())
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Shape, E> {
        Ok(Shape::default())
    }

    fn visit_unit<E: de::Error>(self) -> Result<Shape, E> {
        Ok(Shape::default())
    }

    fn visit_none<E: de::Error>(self) -> Result<Shape, E> {
        Ok(Shape::default())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Shape, A::Error> {
        let mut shape = Shape {
            form: Form::List,
            ..Shape::default()
        };

        if self.deep {
            while let Some(child) = seq.next_element_seed(ShapeSeed { deep: false })? {
                shape.var |= child.var;
                shape.input |= child.input;
            }
        } else {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
        }

        Ok(shape)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Shape, A::Error> {
        let mut shape = Shape {
            form: Form::Map,
            ..Shape::default()
        };

        if self.deep {
            while let Some(key) = map.next_key::<String>()? {
                let child = map.next_value_seed(ShapeSeed { deep: false })?;
                let name = clean_name(&key);

                shape.var |= child.var;
                shape.input |= child.input;

                if !name.is_empty()
                    && shape.names.len() < MAX_LISTED_NAMES
                    && !shape.names.contains(&name)
                {
                    shape.names.push(name);
                }
            }
        } else {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        }

        Ok(shape)
    }
}

/// An address field: its text when it is text of a sane length, nothing otherwise.
pub(super) struct Text(pub(super) Option<String>);

impl<'de> Deserialize<'de> for Text {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Text, D::Error> {
        struct TextVisitor;

        impl<'de> Visitor<'de> for TextVisitor {
            type Value = Text;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a value")
            }

            fn visit_str<E: de::Error>(self, text: &str) -> Result<Text, E> {
                Ok(Text((text.len() <= MAX_URL_BYTES).then(|| text.to_owned())))
            }

            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Text, E> {
                Ok(Text(None))
            }

            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Text, E> {
                Ok(Text(None))
            }

            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Text, E> {
                Ok(Text(None))
            }

            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Text, E> {
                Ok(Text(None))
            }

            fn visit_unit<E: de::Error>(self) -> Result<Text, E> {
                Ok(Text(None))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Text, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}

                Ok(Text(None))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Text, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}

                Ok(Text(None))
            }
        }

        deserializer.deserialize_any(TextVisitor)
    }
}

/// The keys of one server entry this module looks at; every other key is dropped as it is parsed.
#[derive(Default, Deserialize)]
pub(super) struct RawEntry {
    pub(super) command: Option<Shape>,
    pub(super) args: Option<Shape>,
    pub(super) env: Option<Shape>,
    pub(super) cwd: Option<Shape>,
    #[serde(rename = "type")]
    pub(super) kind: Option<Shape>,
    pub(super) url: Option<Text>,
    #[serde(rename = "httpUrl")]
    pub(super) http_url: Option<Text>,
    #[serde(rename = "serverUrl")]
    pub(super) server_url: Option<Text>,
    pub(super) headers: Option<Shape>,
}

/// Limits shared by the seeds of one file, and why a parse stopped (serde's own message is never used).
struct Limits {
    left: Cell<usize>,
    reason: Cell<Option<&'static str>>,
}

impl Limits {
    fn stop<E: de::Error>(&self, reason: &'static str) -> E {
        self.reason.set(Some(reason));

        E::custom("stopped")
    }
}

pub(super) type Servers = Vec<(String, RawEntry)>;

/// A map of server name to entry (or null: none).
struct ServersSeed<'a>(&'a Limits);

impl<'de> DeserializeSeed<'de> for ServersSeed<'_> {
    type Value = Servers;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ServersSeed<'_> {
    type Value = Servers;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a map of servers")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Servers, E> {
        Ok(Vec::new())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers, A::Error> {
        let mut servers: Servers = Vec::new();
        let mut keys: Vec<String> = Vec::new();

        while let Some(key) = map.next_key::<String>()? {
            let name = clean_name(&key);

            if self.0.left.get() == 0 {
                return Err(self.0.stop(TOO_MANY));
            }

            self.0.left.set(self.0.left.get() - 1);

            if keys.contains(&key) {
                return Err(self.0.stop(DUPLICATE_KEY));
            }

            keys.push(key);
            servers.push((name, map.next_value::<RawEntry>()?));
        }

        Ok(servers)
    }
}

/// `projects`: a map of folder to an object that may hold `mcpServers`; the folder is not kept.
struct ProjectsSeed<'a>(&'a Limits);

impl<'de> DeserializeSeed<'de> for ProjectsSeed<'_> {
    type Value = Servers;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ProjectsSeed<'_> {
    type Value = Servers;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a map of projects")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Servers, E> {
        Ok(Vec::new())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers, A::Error> {
        let mut servers = Vec::new();

        while map.next_key::<IgnoredAny>()?.is_some() {
            servers.extend(map.next_value_seed(ProjectSeed(self.0))?);
        }

        Ok(servers)
    }
}

struct ProjectSeed<'a>(&'a Limits);

impl<'de> DeserializeSeed<'de> for ProjectSeed<'_> {
    type Value = Servers;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ProjectSeed<'_> {
    type Value = Servers;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a project")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Servers, E> {
        Ok(Vec::new())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers, A::Error> {
        let mut servers = Vec::new();
        let mut seen = false;

        while let Some(key) = map.next_key::<String>()? {
            if key == "mcpServers" {
                if std::mem::replace(&mut seen, true) {
                    return Err(self.0.stop(DUPLICATE_KEY));
                }

                servers = map.next_value_seed(ServersSeed(self.0))?;
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }

        Ok(servers)
    }
}

/// The whole file: only the tool's servers key (and, for Claude Code, `projects`) is looked into.
struct Document<'a> {
    tool: &'static ToolFile,
    limits: &'a Limits,
}

impl<'de> DeserializeSeed<'de> for Document<'_> {
    type Value = Servers;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for Document<'_> {
    type Value = Servers;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers, A::Error> {
        let mut account = Vec::new();
        let mut projects = Vec::new();
        let (mut saw_servers, mut saw_projects) = (false, false);

        while let Some(key) = map.next_key::<String>()? {
            if key == self.tool.servers_key {
                if std::mem::replace(&mut saw_servers, true) {
                    return Err(self.limits.stop(DUPLICATE_KEY));
                }

                account = map.next_value_seed(ServersSeed(self.limits))?;
            } else if key == "projects" && self.tool.account_projects {
                if std::mem::replace(&mut saw_projects, true) {
                    return Err(self.limits.stop(DUPLICATE_KEY));
                }

                projects = map.next_value_seed(ProjectsSeed(self.limits))?;
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }

        account.extend(projects);

        Ok(account)
    }
}

/// Counts and hashes what is read through it, so the hash is of every byte the parser consumed.
struct Tee<R> {
    inner: R,
    hasher: Sha256,
    read: u64,
}

impl<R: Read> Read for Tee<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buffer)?;

        self.hasher.update(&buffer[..count]);
        self.read += count as u64;

        Ok(count)
    }
}

/// Parses the open file as a stream, so its text is never held whole. The hash is SHA-256 of the file.
pub(super) fn parse_file(
    tool: &'static ToolFile,
    handle: File,
) -> Result<(String, Servers), &'static str> {
    let limits = Limits {
        left: Cell::new(MAX_ENTRIES),
        reason: Cell::new(None),
    };
    let mut reader = BufReader::new(Tee {
        inner: handle.take(MAX_FILE_BYTES + 1),
        hasher: Sha256::new(),
        read: 0,
    });
    let servers = {
        let mut deserializer = serde_json::Deserializer::from_reader(&mut reader);
        let parsed = Document {
            tool,
            limits: &limits,
        }
        .deserialize(&mut deserializer)
        .and_then(|servers| deserializer.end().map(|()| servers));

        parsed.map_err(|_| limits.reason.get().unwrap_or(NOT_VALID))?
    };
    let tee = reader.into_inner();

    if tee.read > MAX_FILE_BYTES {
        return Err(TOO_LARGE);
    }

    Ok((to_hex(&tee.hasher.finalize()), servers))
}

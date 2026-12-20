//! The streaming parse of one config file: a closed set of keys, values inspected as they pass and dropped.

use std::cell::Cell;
use std::fmt;
use std::fs::File;
use std::io::{self, BufReader, Read};
use std::marker::PhantomData;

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

pub(super) type Servers<T = RawEntry> = Vec<(String, T)>;

/// A map of server name to entry (or null: none).
struct ServersSeed<'a, T>(&'a Limits, PhantomData<T>);

impl<'de, T: Deserialize<'de>> DeserializeSeed<'de> for ServersSeed<'_, T> {
    type Value = Servers<T>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers<T>, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de, T: Deserialize<'de>> Visitor<'de> for ServersSeed<'_, T> {
    type Value = Servers<T>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a map of servers")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Servers<T>, E> {
        Ok(Vec::new())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers<T>, A::Error> {
        let mut servers: Servers<T> = Vec::new();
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
            servers.push((name, map.next_value::<T>()?));
        }

        Ok(servers)
    }
}

/// `projects`: a map of folder to an object that may hold `mcpServers`; the folder is not kept.
struct ProjectsSeed<'a, T>(&'a Limits, PhantomData<T>);

impl<'de, T: Deserialize<'de>> DeserializeSeed<'de> for ProjectsSeed<'_, T> {
    type Value = Servers<T>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers<T>, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de, T: Deserialize<'de>> Visitor<'de> for ProjectsSeed<'_, T> {
    type Value = Servers<T>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a map of projects")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Servers<T>, E> {
        Ok(Vec::new())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers<T>, A::Error> {
        let mut servers = Vec::new();

        while map.next_key::<IgnoredAny>()?.is_some() {
            servers.extend(map.next_value_seed(ProjectSeed(self.0, PhantomData))?);
        }

        Ok(servers)
    }
}

struct ProjectSeed<'a, T>(&'a Limits, PhantomData<T>);

impl<'de, T: Deserialize<'de>> DeserializeSeed<'de> for ProjectSeed<'_, T> {
    type Value = Servers<T>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers<T>, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de, T: Deserialize<'de>> Visitor<'de> for ProjectSeed<'_, T> {
    type Value = Servers<T>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a project")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Servers<T>, E> {
        Ok(Vec::new())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers<T>, A::Error> {
        let mut servers = Vec::new();
        let mut seen = false;

        while let Some(key) = map.next_key::<String>()? {
            if key == "mcpServers" {
                if std::mem::replace(&mut seen, true) {
                    return Err(self.0.stop(DUPLICATE_KEY));
                }

                servers = map.next_value_seed(ServersSeed(self.0, PhantomData))?;
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }

        Ok(servers)
    }
}

/// The whole file: only the tool's servers key (and, for Claude Code, `projects`) is looked into.
struct Document<'a, T> {
    tool: &'static ToolFile,
    limits: &'a Limits,
    /// Whether Claude Code's `projects.<path>.mcpServers` are read at all (a command read leaves them out).
    projects: bool,
    entries: PhantomData<T>,
}

impl<'de, T: Deserialize<'de>> DeserializeSeed<'de> for Document<'_, T> {
    type Value = Servers<T>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Servers<T>, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de, T: Deserialize<'de>> Visitor<'de> for Document<'_, T> {
    type Value = Servers<T>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Servers<T>, A::Error> {
        let mut account = Vec::new();
        let mut projects = Vec::new();
        let (mut saw_servers, mut saw_projects) = (false, false);

        while let Some(key) = map.next_key::<String>()? {
            if key == self.tool.servers_key {
                if std::mem::replace(&mut saw_servers, true) {
                    return Err(self.limits.stop(DUPLICATE_KEY));
                }

                account = map.next_value_seed(ServersSeed(self.limits, PhantomData))?;
            } else if key == "projects" && self.tool.account_projects && self.projects {
                if std::mem::replace(&mut saw_projects, true) {
                    return Err(self.limits.stop(DUPLICATE_KEY));
                }

                projects = map.next_value_seed(ProjectsSeed(self.limits, PhantomData))?;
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
    parse_as(tool, handle, true)
}

/// The same parse, keeping the keys a local server is started from. Only the tool's own `mcpServers`: Claude Code's
/// per-project servers are not read.
pub(super) fn parse_launch_file(
    tool: &'static ToolFile,
    handle: File,
) -> Result<(String, Servers<RawLaunch>), &'static str> {
    parse_as(tool, handle, false)
}

fn parse_as<T: for<'de> Deserialize<'de>>(
    tool: &'static ToolFile,
    handle: File,
    projects: bool,
) -> Result<(String, Servers<T>), &'static str> {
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
            projects,
            entries: PhantomData::<T>,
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

/// The scalar `visit_*` methods of a visitor that answers "not the shape wanted" with `Self::Value::bad()` instead of failing
/// the whole file.
macro_rules! bad_scalars {
    ($($method:ident($ty:ty)),* $(,)?) => {
        $(
            fn $method<E: de::Error>(self, _: $ty) -> Result<Self::Value, E> {
                Ok(Self::Value::bad())
            }
        )*
    };
}

/// Longest text of a command, an argument or a variable that is kept; a longer one marks the entry, never a cut one.
const MAX_LAUNCH_TEXT: usize = 4096;
/// Arguments and variables kept per entry: one more than a local server may hold, so a longer list is seen as too long.
const MAX_KEPT: usize = 51;

/// One text of a command line. The value is kept only for the local read of command servers; it has no `Debug`, so no log line
/// or assertion message can carry it.
pub(super) enum Piece {
    Text(String),
    /// Text, but longer than is kept.
    Over,
    /// Not text.
    Other,
}

impl Piece {
    fn bad() -> Self {
        Self::Other
    }
}

impl<'de> Deserialize<'de> for Piece {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Piece, D::Error> {
        struct PieceVisitor;

        impl<'de> Visitor<'de> for PieceVisitor {
            type Value = Piece;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a value")
            }

            fn visit_str<E: de::Error>(self, text: &str) -> Result<Piece, E> {
                Ok(if text.len() <= MAX_LAUNCH_TEXT {
                    Piece::Text(text.to_owned())
                } else {
                    Piece::Over
                })
            }

            bad_scalars!(
                visit_bool(bool),
                visit_i64(i64),
                visit_u64(u64),
                visit_f64(f64)
            );

            fn visit_unit<E: de::Error>(self) -> Result<Piece, E> {
                Ok(Piece::Other)
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Piece, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}

                Ok(Piece::Other)
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Piece, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}

                Ok(Piece::Other)
            }
        }

        deserializer.deserialize_any(PieceVisitor)
    }
}

/// A command's arguments: every one text, at most [`MAX_KEPT`] kept.
#[derive(Default)]
pub(super) struct Args {
    pub(super) items: Vec<String>,
    /// Not a list of texts, or one of them is too long.
    pub(super) bad: bool,
}

impl Args {
    fn bad() -> Self {
        Self {
            bad: true,
            ..Self::default()
        }
    }
}

impl<'de> Deserialize<'de> for Args {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Args, D::Error> {
        struct ArgsVisitor;

        impl<'de> Visitor<'de> for ArgsVisitor {
            type Value = Args;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a list")
            }

            fn visit_unit<E: de::Error>(self) -> Result<Args, E> {
                Ok(Args::default())
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Args, A::Error> {
                let mut args = Args::default();

                while let Some(piece) = seq.next_element::<Piece>()? {
                    match piece {
                        Piece::Text(text) if args.items.len() < MAX_KEPT => args.items.push(text),
                        Piece::Text(_) => {}
                        Piece::Over | Piece::Other => args.bad = true,
                    }
                }

                Ok(args)
            }

            bad_scalars!(
                visit_str(&str),
                visit_bool(bool),
                visit_i64(i64),
                visit_u64(u64),
                visit_f64(f64)
            );

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Args, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}

                Ok(Args::bad())
            }
        }

        deserializer.deserialize_any(ArgsVisitor)
    }
}

/// A command's environment: names and values, at most [`MAX_KEPT`] kept. The values exist only here and in the local settings
/// the person confirms; no `Debug`.
#[derive(Default)]
pub(super) struct Env {
    pub(super) pairs: Vec<(String, String)>,
    /// Not a map of texts, a name no program can read, a name twice, or a value that is too long.
    pub(super) bad: bool,
}

impl Env {
    fn bad() -> Self {
        Self {
            bad: true,
            ..Self::default()
        }
    }
}

/// Longest variable name that is kept.
const MAX_ENV_NAME_BYTES: usize = 128;

/// A name a process environment can hold and a shell would not mistake for something else.
fn is_env_name(name: &str) -> bool {
    let mut chars = name.chars();

    name.len() <= MAX_ENV_NAME_BYTES
        && chars
            .next()
            .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|next| next.is_ascii_alphanumeric() || next == '_')
}

impl<'de> Deserialize<'de> for Env {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Env, D::Error> {
        struct EnvVisitor;

        impl<'de> Visitor<'de> for EnvVisitor {
            type Value = Env;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a map")
            }

            fn visit_unit<E: de::Error>(self) -> Result<Env, E> {
                Ok(Env::default())
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Env, A::Error> {
                let mut env = Env::default();

                while let Some(name) = map.next_key::<String>()? {
                    let piece = map.next_value::<Piece>()?;

                    match piece {
                        Piece::Text(value) if is_env_name(&name) => {
                            if env.pairs.iter().any(|(earlier, _)| *earlier == name) {
                                env.bad = true;
                            } else if env.pairs.len() < MAX_KEPT {
                                env.pairs.push((name, value));
                            }
                        }
                        _ => env.bad = true,
                    }
                }

                Ok(env)
            }

            bad_scalars!(
                visit_str(&str),
                visit_bool(bool),
                visit_i64(i64),
                visit_u64(u64),
                visit_f64(f64)
            );

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Env, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}

                Ok(Env::bad())
            }
        }

        deserializer.deserialize_any(EnvVisitor)
    }
}

/// The keys a local server is started from. Read by the second pass over a user file, for command servers only.
#[derive(Default, Deserialize)]
pub(super) struct RawLaunch {
    pub(super) command: Option<Piece>,
    pub(super) args: Option<Args>,
    pub(super) env: Option<Env>,
}

//! Text a person approves must read as what runs. A command or a file can hold characters that draw nothing or turn the direction
//! of the text around them (a right-to-left override, a zero-width space, a byte order mark), so what is on the screen is not what
//! the shell reads. [`spell`] writes each of them out where it stands, as `<U+202E>`, and says whether the text needs a warning.
//! It is for display only: the text that runs, is hashed or is signed is never the spelled one.
//!
//! The TypeScript twin is `packages/ai/src/utils/unseen-text.ts`. Both keep their lists in `tests/common/unseen_text.json`, and the
//! tests of both check their own against it and run its cases. Change the rule in both.
//!
//! A mark is an ALARM unless something in the text explains it; then it is QUIET, spelled and with no warning. The explanations are in
//! [`kind_of`] and in the header of the TypeScript twin. A command or a path is read more strictly than a file or prose: there a
//! look-alike space and the invisible parts of an emoji are marked too. (An unpaired surrogate cannot be in a Rust string; the
//! TypeScript side spells it quietly.)

/// What the text is: a command or a path (a carriage return and a look-alike space matter), a file's content (a `\r\n` is a line, and a
/// byte order mark at its very start is ordinary), or prose such as a plan (a `\r\n` is a line; spaces are the writer's own).
/// An `Argument` is one of a tool that holds a command or a path: every mark a command shows is shown, and what warns is what warns in prose,
/// but a direction mark is explained only by what is right beside it, and a Mongolian mark by nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextKind {
    Argument,
    Command,
    File,
    Prose,
}

impl TextKind {
    /// Whether a text of this kind shows every mark: two commands or paths that differ by one look the same.
    fn shows_all(self) -> bool {
        matches!(self, TextKind::Argument | TextKind::Command)
    }
}

/// What [`spell`] made of a text.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Spelled {
    /// Some mark has no explanation: the person is told the text holds hidden characters.
    pub alarm: bool,
    /// How many marks have none.
    pub alarms: usize,
    /// Any mark at all, quiet or not.
    pub marks: bool,
    /// The text with each mark written `<U+202E>`. A literal `<U+` in it is written so that it cannot pass for a mark.
    pub text: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Alarm,
    Plain,
    Quiet,
}

/// The one tool whose top-level `content` is a file's, not words.
pub const FILE_WRITE_TOOL: &str = "fs_write";

const ZWNJ: u32 = 0x200C;
const ZWJ: u32 = 0x200D;
const BLACK_FLAG: u32 = 0x1F3F4;
const CANCEL_TAG: u32 = 0xE007F;
const KEYCAP: u32 = 0x20E3;
const BYTE_ORDER_MARK: u32 = 0xFEFF;
const ZERO_WIDTH_SPACE: u32 = 0x200B;
/// The left-to-right and right-to-left marks. The Arabic letter mark is ordinary nowhere.
const DIRECTION_MARKS: [u32; 2] = [0x200E, 0x200F];
/// The letters a mark of Mongolian spelling (U+180B to U+180F) follows.
const MONGOLIAN_LETTERS: [(u32, u32); 1] = [(0x1820, 0x18AA)];
/// The arguments that hold a command or a path, by any tool and at any depth. The TypeScript twin has the same list.
const COMMAND_FIELDS: [&str; 4] = ["command", "cwd", "path", "workingDir"];
/// The tag letters of the three flags that are emoji sequences (England, Scotland, Wales).
const SUBDIVISIONS: [&str; 3] = ["gbeng", "gbsct", "gbwls"];

fn within(table: &[(u32, u32)], code: u32) -> bool {
    table
        .binary_search_by(|&(low, high)| {
            if code < low {
                std::cmp::Ordering::Greater
            } else if code > high {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

fn is_emoji(letter: Option<&char>) -> bool {
    letter.is_some_and(|&letter| within(&EMOJI, letter as u32))
}

fn is_emoji_selector(code: u32) -> bool {
    code == 0xFE0E || code == 0xFE0F
}

fn is_in(table: &[(u32, u32)], letter: Option<&char>) -> bool {
    letter.is_some_and(|&letter| within(table, letter as u32))
}

/// A letter of a script that is seen: the blocks hold a few marks of their own, and one mark never explains another.
fn is_letter_of(table: &[(u32, u32)], letter: Option<&char>) -> bool {
    is_in(table, letter) && !is_in(&HIDDEN, letter)
}

/// The positions on a line whose first letter is one of a right-to-left script: that is how such a line starts, and a command line does not.
fn right_to_left_lines(letters: &[char]) -> Vec<bool> {
    letters
        .split_inclusive(|&letter| letter == '\n')
        .flat_map(|line| {
            let first = line.iter().find(|&letter| {
                !is_in(&DIRECTIONLESS, Some(letter)) && !is_in(&HIDDEN, Some(letter))
            });

            std::iter::repeat_n(is_in(&RTL_SCRIPTS, first), line.len())
        })
        .collect()
}

/// The positions of the tag characters of well-formed subdivision flags: after the black flag, up to the cancel tag.
fn flag_tags(letters: &[char]) -> Vec<bool> {
    let mut in_flag = vec![false; letters.len()];

    for (at, &letter) in letters.iter().enumerate() {
        if letter as u32 != BLACK_FLAG {
            continue;
        }

        for code in SUBDIVISIONS {
            let tags: Vec<u32> = code.bytes().map(|b| 0xE0000 + u32::from(b)).collect();
            let end = at + 1 + tags.len();

            if letters.len() > end
                && tags
                    .iter()
                    .enumerate()
                    .all(|(offset, &tag)| letters[at + 1 + offset] as u32 == tag)
                && letters[end] as u32 == CANCEL_TAG
            {
                in_flag[at + 1..=end].iter_mut().for_each(|on| *on = true);
            }
        }
    }

    in_flag
}

/// What is read about a text once, before its characters are judged one by one.
struct Reading {
    /// The place (in characters) where a byte order mark is the start of a file's content.
    file_start: Option<usize>,
    in_flag: Vec<bool>,
    in_rtl_line: Vec<bool>,
    kind: TextKind,
    letters: Vec<char>,
}

fn kind_of(reading: &Reading, at: usize) -> Kind {
    let Reading { kind, letters, .. } = reading;
    let code = letters[at] as u32;
    let before = at.checked_sub(1).and_then(|i| letters.get(i));
    let after = letters.get(at + 1);
    let is_command = *kind == TextKind::Command;

    // A joiner between emoji, the first of which may carry its own emoji selector, joins them into one picture.
    let joins_emoji = || {
        let base = match before {
            Some(&selector) if is_emoji_selector(selector as u32) => {
                at.checked_sub(2).and_then(|i| letters.get(i))
            }
            other => other,
        };

        is_emoji(base) && is_emoji(after)
    };
    let selects_emoji = || {
        let keycap = before.is_some_and(|&b| matches!(b, '#' | '*' | '0'..='9'))
            && after.is_some_and(|&a| a as u32 == KEYCAP);

        is_emoji(before) || keycap
    };

    if reading.in_flag[at]
        || (code == ZWJ && joins_emoji())
        || (is_emoji_selector(code) && selects_emoji())
    {
        return if kind.shows_all() {
            Kind::Quiet
        } else {
            Kind::Plain
        };
    }

    let near = |table: &[(u32, u32)]| [is_letter_of(table, before), is_letter_of(table, after)];
    let is_explained = match code {
        // Between two letters of a script that uses them; outside a command one such letter is enough (a Persian suffix after a Latin
        // word, an old Malayalam joiner before a space).
        ZWJ | ZWNJ => match near(&JOINER_SCRIPTS) {
            [true, true] => true,
            [left, right] => !is_command && (left || right),
        },
        ZERO_WIDTH_SPACE => !is_command && near(&SPACE_SCRIPTS).contains(&true),
        // The start of a file that starts with one is an ordinary file.
        BYTE_ORDER_MARK => reading.file_start == Some(at),
        0x180B..=0x180F => !kind.shows_all() && is_in(&MONGOLIAN_LETTERS, before),
        0xFE00..=0xFE0D | 0xE0100..=0xE01EF => is_in(&IDEOGRAPHS, before),
        // Beside a right-to-left letter, or on a line that starts with one, but not right by a digit, whose number it can reorder. In an
        // argument that holds a command only what is beside it counts; in a command nothing does.
        _ if DIRECTION_MARKS.contains(&code) => {
            let is_by_digit = [before, after]
                .into_iter()
                .flatten()
                .any(char::is_ascii_digit);
            let is_explained_by_line = !kind.shows_all() && reading.in_rtl_line[at] && !is_by_digit;

            !is_command && (near(&RTL_SCRIPTS).contains(&true) || is_explained_by_line)
        }
        // Look-alikes and private use say nothing about what runs; a space that is not one only matters in a command or a path.
        _ => within(&QUIET, code) || (kind.shows_all() && within(&SPACES, code)),
    };

    if is_explained {
        Kind::Quiet
    } else {
        Kind::Alarm
    }
}

/// `U+202E`: the code point as people write it, at least four digits.
pub fn label(code: u32) -> String {
    format!("U+{code:04X}")
}

/// Every character of `text` judged and written, handed to `each` as it goes: the place it stood at (a byte offset), what it was
/// judged to be, and how it is written. `file_start`: where, in characters, a byte order mark is the start of a file's content (the
/// start of the text, for a file). Nothing is allocated per character, so a megabyte of text is cheap to spell more than once.
fn spellings(
    text: &str,
    text_kind: TextKind,
    file_start: Option<usize>,
    mut each: impl FnMut(usize, Kind, &str),
) {
    let letters: Vec<char> = text.chars().collect();
    let reading = Reading {
        file_start,
        in_flag: flag_tags(&letters),
        in_rtl_line: right_to_left_lines(&letters),
        kind: text_kind,
        letters,
    };
    let letters = &reading.letters;
    let mut mark = String::new();

    for (index, (at, _)) in text.char_indices().enumerate() {
        let letter = letters[index];
        let code = letter as u32;
        let kind = if letter == '\r' {
            if text_kind != TextKind::Command && letters.get(index + 1) == Some(&'\n') {
                Kind::Plain
            } else {
                Kind::Alarm
            }
        } else if letter != '\n'
            && letter != '\t'
            && within(&HIDDEN, code)
            && (text_kind.shows_all() || !within(&SPACES, code))
        {
            kind_of(&reading, index)
        } else {
            Kind::Plain
        };

        match kind {
            // A `<U+` the text had itself: its `<` is written as a code, which a mark never is, so it cannot pass for a mark.
            Kind::Plain if letter == '<' && letters[index + 1..].starts_with(&['U', '+']) => {
                each(at, kind, "<U+003C>");
            }
            Kind::Plain => each(at, kind, letter.encode_utf8(&mut [0; 4])),
            Kind::Alarm | Kind::Quiet => {
                mark.clear();
                mark.push('<');
                mark.push_str(&label(code));
                mark.push('>');
                each(at, kind, &mark);
            }
        }
    }
}

fn add(out: &mut Spelled, kind: Kind, written: &str) {
    match kind {
        Kind::Plain => {}
        Kind::Quiet => out.marks = true,
        Kind::Alarm => {
            out.marks = true;
            out.alarms += 1;
            out.alarm = true;
        }
    }

    out.text.push_str(written);
}

/// `text` with every hidden character written out where it stands. A `\r\n` is plain layout in a file or prose (Windows lines); a
/// shell command keeps it spelled, since the shell reads the `\r`. Newline and tab are layout and never spelled.
pub fn spell(text: &str, text_kind: TextKind) -> Spelled {
    let mut out = Spelled::default();

    spellings(
        text,
        text_kind,
        (text_kind == TextKind::File).then_some(0),
        |_, kind, written| add(&mut out, kind, written),
    );

    out
}

/// Whether a string of a call's arguments holds a mark nothing explains, judged as what it is.
fn holds_alarm(text: &str, text_kind: TextKind) -> bool {
    let mut alarm = false;

    spellings(
        text,
        text_kind,
        (text_kind == TextKind::File).then_some(0),
        |_, kind, _| alarm |= kind == Kind::Alarm,
    );

    alarm
}

/// Whether any string of a call's arguments, a key too, holds a hidden character that nothing explains. Each is judged as the raw string
/// the tool is given, never as the arguments written out as JSON, where a carriage return is already `\r` and an escape character
/// `\u001b` and so hides nothing. The TypeScript twin is `inputTexts`: the strings are prose, except that the top-level `content` of a
/// file write is a file's (a byte order mark at its start is ordinary) and what one of `COMMAND_FIELDS` holds is an argument. Any other
/// tool's `content`, an MCP server's included, is prose.
pub fn input_alarm(input: &serde_json::Value, file_write: bool) -> bool {
    // Everything in an argument that holds a command is one; a file is only the string itself.
    fn visit(value: &serde_json::Value, kind: TextKind) -> bool {
        let is_argument = kind == TextKind::Argument;

        match value {
            serde_json::Value::String(text) => holds_alarm(text, kind),
            serde_json::Value::Array(entries) => entries
                .iter()
                .any(|entry| visit(entry, argument_or_prose(is_argument))),
            serde_json::Value::Object(entries) => entries
                .iter()
                .any(|(key, entry)| visit_field(key, entry, is_argument)),
            _ => false,
        }
    }

    fn visit_field(key: &str, entry: &serde_json::Value, is_argument: bool) -> bool {
        let is_argument = is_argument || COMMAND_FIELDS.contains(&key);

        holds_alarm(key, TextKind::Prose) || visit(entry, argument_or_prose(is_argument))
    }

    match input {
        serde_json::Value::Object(entries) => entries.iter().any(|(key, entry)| {
            if file_write && key == "content" {
                visit(entry, TextKind::File)
            } else {
                visit_field(key, entry, false)
            }
        }),
        other => visit(other, TextKind::Prose),
    }
}

fn argument_or_prose(is_argument: bool) -> TextKind {
    if is_argument {
        TextKind::Argument
    } else {
        TextKind::Prose
    }
}

/// The arguments of a call, as the "exact input" of a prompt shows them: written as JSON, every mark in it written out, all that a command
/// shows in an argument that holds one. Whether it warns is `input_alarm`'s word, judged on the strings themselves. The `content` of a
/// `fs_write` is a file's: a byte order mark at its start is ordinary.
pub fn spell_input(tool: &str, input: &serde_json::Value) -> Spelled {
    let file_write = tool == FILE_WRITE_TOOL;
    let printed = serde_json::to_string_pretty(input).unwrap_or_default();
    // How far the argument that holds a command is indented, while the lines are its own.
    let mut argument: Option<usize> = None;
    let mut out = Spelled::default();

    // Each field, and each entry of a list, starts a line: a line feed in a string is written `\n`.
    for line in printed.split_inclusive('\n') {
        let field = line.trim_start_matches(' ');
        let indent = line.len() - field.len();
        let is_field = |name: &str| {
            field
                .strip_prefix('"')
                .and_then(|rest| rest.strip_prefix(name))
                .is_some_and(|rest| rest.starts_with("\": "))
        };

        if argument.is_none_or(|of| indent <= of) {
            argument = COMMAND_FIELDS
                .iter()
                .any(|name| is_field(name))
                .then_some(indent);
        }

        let is_content = file_write && indent == 2 && is_field("content");

        spellings(
            line,
            argument_or_prose(argument.is_some()),
            is_content.then_some("  \"content\": \"".len()),
            |_, kind, written| add(&mut out, kind, written),
        );
    }

    out.alarm = input_alarm(input, file_write);

    out
}

/// A file's content judged once and written in three parts, so that a cut never splits what one character means to the next (a
/// carriage return from its line feed, a joiner from its emoji): `head` is what starts before `head_end`, `tail` what starts at or after
/// `tail_start` (byte offsets), and the middle, which the person is not shown, is only counted.
pub struct Parts {
    pub alarm: bool,
    pub head: String,
    pub middle_alarms: usize,
    pub tail: String,
}

pub fn spell_parts(text: &str, head_end: usize, tail_start: usize) -> Parts {
    let mut parts = Parts {
        alarm: false,
        head: String::new(),
        middle_alarms: 0,
        tail: String::new(),
    };

    spellings(text, TextKind::File, Some(0), |at, kind, written| {
        parts.alarm |= kind == Kind::Alarm;

        if at < head_end {
            parts.head.push_str(written);
        } else if at >= tail_start {
            parts.tail.push_str(written);
        } else {
            parts.middle_alarms += usize::from(kind == Kind::Alarm);
        }
    });

    parts
}

// The lists below are written from `tests/common/unseen_text.json`; a test keeps them equal to it.

/// Every code point that is spelled out in a command, the look-alike spaces included (a newline and a tab are layout, a carriage return is spelled).
pub(crate) const HIDDEN: [(u32, u32); 29] = [
    (0x0, 0x8),
    (0xB, 0x1F),
    (0x7F, 0xA0),
    (0xAD, 0xAD),
    (0x34F, 0x34F),
    (0x61C, 0x61C),
    (0x115F, 0x1160),
    (0x1680, 0x1680),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x2000, 0x200F),
    (0x2028, 0x202F),
    (0x205F, 0x206F),
    (0x2800, 0x2800),
    (0x3000, 0x3000),
    (0x3164, 0x3164),
    (0xE000, 0xF8FF),
    (0xFE00, 0xFE0F),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFFC),
    (0x13430, 0x1343F),
    (0x16FE4, 0x16FE4),
    (0x1BCA0, 0x1BCA3),
    (0x1D159, 0x1D15A),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
    (0xF0000, 0xFFFFD),
    (0x100000, 0x10FFFD),
];

/// The ones among them that are always spelled without a warning: look-alikes that draw nothing, and private use.
pub(crate) const QUIET: [(u32, u32); 7] = [
    (0x2800, 0x2800),
    (0xE000, 0xF8FF),
    (0xFFFC, 0xFFFC),
    (0x16FE4, 0x16FE4),
    (0x1D159, 0x1D15A),
    (0xF0000, 0xFFFFD),
    (0x100000, 0x10FFFD),
];

/// Look-alike spaces: spelled in a command or a path only, never in prose or a file.
pub(crate) const SPACES: [(u32, u32); 6] = [
    (0xA0, 0xA0),
    (0x1680, 0x1680),
    (0x2000, 0x200A),
    (0x202F, 0x202F),
    (0x205F, 0x205F),
    (0x3000, 0x3000),
];

/// What a zero width joiner may join, and what an emoji selector may follow.
pub(crate) const EMOJI: [(u32, u32); 155] = [
    (0xA9, 0xA9),
    (0xAE, 0xAE),
    (0x203C, 0x203C),
    (0x2049, 0x2049),
    (0x2122, 0x2122),
    (0x2139, 0x2139),
    (0x2194, 0x2199),
    (0x21A9, 0x21AA),
    (0x231A, 0x231B),
    (0x2328, 0x2328),
    (0x23CF, 0x23CF),
    (0x23E9, 0x23F3),
    (0x23F8, 0x23FA),
    (0x24C2, 0x24C2),
    (0x25AA, 0x25AB),
    (0x25B6, 0x25B6),
    (0x25C0, 0x25C0),
    (0x25FB, 0x25FE),
    (0x2600, 0x2604),
    (0x260E, 0x260E),
    (0x2611, 0x2611),
    (0x2614, 0x2615),
    (0x2618, 0x2618),
    (0x261D, 0x261D),
    (0x2620, 0x2620),
    (0x2622, 0x2623),
    (0x2626, 0x2626),
    (0x262A, 0x262A),
    (0x262E, 0x262F),
    (0x2638, 0x263A),
    (0x2640, 0x2640),
    (0x2642, 0x2642),
    (0x2648, 0x2653),
    (0x265F, 0x2660),
    (0x2663, 0x2663),
    (0x2665, 0x2666),
    (0x2668, 0x2668),
    (0x267B, 0x267B),
    (0x267E, 0x267F),
    (0x2692, 0x2697),
    (0x2699, 0x2699),
    (0x269B, 0x269C),
    (0x26A0, 0x26A1),
    (0x26A7, 0x26A7),
    (0x26AA, 0x26AB),
    (0x26B0, 0x26B1),
    (0x26BD, 0x26BE),
    (0x26C4, 0x26C5),
    (0x26C8, 0x26C8),
    (0x26CE, 0x26CF),
    (0x26D1, 0x26D1),
    (0x26D3, 0x26D4),
    (0x26E9, 0x26EA),
    (0x26F0, 0x26F5),
    (0x26F7, 0x26FA),
    (0x26FD, 0x26FD),
    (0x2702, 0x2702),
    (0x2705, 0x2705),
    (0x2708, 0x270D),
    (0x270F, 0x270F),
    (0x2712, 0x2712),
    (0x2714, 0x2714),
    (0x2716, 0x2716),
    (0x271D, 0x271D),
    (0x2721, 0x2721),
    (0x2728, 0x2728),
    (0x2733, 0x2734),
    (0x2744, 0x2744),
    (0x2747, 0x2747),
    (0x274C, 0x274C),
    (0x274E, 0x274E),
    (0x2753, 0x2755),
    (0x2757, 0x2757),
    (0x2763, 0x2764),
    (0x2795, 0x2797),
    (0x27A1, 0x27A1),
    (0x27B0, 0x27B0),
    (0x27BF, 0x27BF),
    (0x2934, 0x2935),
    (0x2B05, 0x2B07),
    (0x2B1B, 0x2B1C),
    (0x2B50, 0x2B50),
    (0x2B55, 0x2B55),
    (0x3030, 0x3030),
    (0x303D, 0x303D),
    (0x3297, 0x3297),
    (0x3299, 0x3299),
    (0x1F004, 0x1F004),
    (0x1F02C, 0x1F02F),
    (0x1F094, 0x1F09F),
    (0x1F0AF, 0x1F0B0),
    (0x1F0C0, 0x1F0C0),
    (0x1F0CF, 0x1F0D0),
    (0x1F0F6, 0x1F0FF),
    (0x1F170, 0x1F171),
    (0x1F17E, 0x1F17F),
    (0x1F18E, 0x1F18E),
    (0x1F191, 0x1F19A),
    (0x1F1AE, 0x1F1FF),
    (0x1F201, 0x1F20F),
    (0x1F21A, 0x1F21A),
    (0x1F22F, 0x1F22F),
    (0x1F232, 0x1F23A),
    (0x1F23C, 0x1F23F),
    (0x1F249, 0x1F25F),
    (0x1F266, 0x1F321),
    (0x1F324, 0x1F393),
    (0x1F396, 0x1F397),
    (0x1F399, 0x1F39B),
    (0x1F39E, 0x1F3F0),
    (0x1F3F3, 0x1F3F5),
    (0x1F3F7, 0x1F4FD),
    (0x1F4FF, 0x1F53D),
    (0x1F549, 0x1F54E),
    (0x1F550, 0x1F567),
    (0x1F56F, 0x1F570),
    (0x1F573, 0x1F57A),
    (0x1F587, 0x1F587),
    (0x1F58A, 0x1F58D),
    (0x1F590, 0x1F590),
    (0x1F595, 0x1F596),
    (0x1F5A4, 0x1F5A5),
    (0x1F5A8, 0x1F5A8),
    (0x1F5B1, 0x1F5B2),
    (0x1F5BC, 0x1F5BC),
    (0x1F5C2, 0x1F5C4),
    (0x1F5D1, 0x1F5D3),
    (0x1F5DC, 0x1F5DE),
    (0x1F5E1, 0x1F5E1),
    (0x1F5E3, 0x1F5E3),
    (0x1F5E8, 0x1F5E8),
    (0x1F5EF, 0x1F5EF),
    (0x1F5F3, 0x1F5F3),
    (0x1F5FA, 0x1F64F),
    (0x1F680, 0x1F6C5),
    (0x1F6CB, 0x1F6D2),
    (0x1F6D5, 0x1F6E5),
    (0x1F6E9, 0x1F6E9),
    (0x1F6EB, 0x1F6F0),
    (0x1F6F3, 0x1F6FF),
    (0x1F7DA, 0x1F7FF),
    (0x1F80C, 0x1F80F),
    (0x1F848, 0x1F84F),
    (0x1F85A, 0x1F85F),
    (0x1F888, 0x1F88F),
    (0x1F8AE, 0x1F8AF),
    (0x1F8BC, 0x1F8BF),
    (0x1F8C2, 0x1F8CF),
    (0x1F8D9, 0x1F8FF),
    (0x1F90C, 0x1F93A),
    (0x1F93C, 0x1F945),
    (0x1F947, 0x1F9FF),
    (0x1FA58, 0x1FA5F),
    (0x1FA6E, 0x1FAFF),
    (0x1FC00, 0x1FFFD),
];

/// Scripts that write a joiner or non-joiner between their own letters.
pub(crate) const JOINER_SCRIPTS: [(u32, u32); 9] = [
    (0x600, 0x6FF),
    (0x700, 0x77F),
    (0x860, 0x8FF),
    (0x900, 0xDFF),
    (0x1000, 0x109F),
    (0x1780, 0x17FF),
    (0x1800, 0x18AF),
    (0xFB50, 0xFDFF),
    (0xFE70, 0xFEFE),
];

/// Scripts written without spaces, which take a zero-width space between words (Thai, Lao, Burmese, Khmer).
pub(crate) const SPACE_SCRIPTS: [(u32, u32); 5] = [
    (0xE00, 0xEFF),
    (0x1000, 0x109F),
    (0x1780, 0x17FF),
    (0xA9E0, 0xA9FF),
    (0xAA60, 0xAA7F),
];

/// Right-to-left scripts, beside whose letters a direction mark is ordinary (Hebrew, Arabic, Syriac, Thaana, and their presentation forms).
pub(crate) const RTL_SCRIPTS: [(u32, u32); 4] = [
    (0x590, 0x8FF),
    (0xFB1D, 0xFD3F),
    (0xFD50, 0xFDFF),
    (0xFE70, 0xFEFE),
];

/// What says nothing about the direction of a line: controls, digits, spaces, punctuation, symbols, combining marks. A character missing here
/// counts as a letter of no right-to-left script, so a line is taken for a right-to-left one too seldom, never too often.
pub(crate) const DIRECTIONLESS: [(u32, u32); 55] = [
    (0x0, 0x40),
    (0x5B, 0x60),
    (0x7B, 0xA9),
    (0xAB, 0xB4),
    (0xB6, 0xB9),
    (0xBB, 0xBF),
    (0xD7, 0xD7),
    (0xF7, 0xF7),
    (0x300, 0x36F),
    (0x591, 0x5CF),
    (0x5F3, 0x5F4),
    (0x600, 0x61F),
    (0x64B, 0x66D),
    (0x670, 0x670),
    (0x6D4, 0x6D4),
    (0x6D6, 0x6E4),
    (0x6E7, 0x6ED),
    (0x6F0, 0x6F9),
    (0x6FD, 0x6FE),
    (0x700, 0x70F),
    (0x711, 0x711),
    (0x730, 0x74A),
    (0x7A6, 0x7B0),
    (0x7C0, 0x7C9),
    (0x7EB, 0x7F3),
    (0x7F6, 0x7F9),
    (0x7FD, 0x7FF),
    (0x816, 0x819),
    (0x81B, 0x823),
    (0x825, 0x827),
    (0x829, 0x83F),
    (0x859, 0x85F),
    (0x888, 0x888),
    (0x890, 0x89F),
    (0x8CA, 0x8FF),
    (0x1680, 0x1680),
    (0x2000, 0x206F),
    (0x20A0, 0x20FF),
    (0x2190, 0x2BFF),
    (0x2E00, 0x2E2E),
    (0x2E30, 0x2E7F),
    (0x3000, 0x3004),
    (0x3008, 0x3020),
    (0xFB1E, 0xFB1E),
    (0xFB29, 0xFB29),
    (0xFBB2, 0xFBD2),
    (0xFD3E, 0xFD4F),
    (0xFD90, 0xFD91),
    (0xFDC8, 0xFDCF),
    (0xFDFC, 0xFE6F),
    (0xFEFF, 0xFEFF),
    (0xFF01, 0xFF20),
    (0xFF3B, 0xFF40),
    (0xFF5B, 0xFF65),
    (0x1F000, 0x1FAFF),
];

/// Where an ideographic variation selector may follow its base.
pub(crate) const IDEOGRAPHS: [(u32, u32); 6] = [
    (0x2E80, 0x2FDF),
    (0x3005, 0x3007),
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),
    (0x20000, 0x3FFFF),
];

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/common/unseen_text.json")).unwrap()
    }

    fn ranges(shared: &Value, key: &str) -> Vec<(u32, u32)> {
        shared[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| {
                (
                    pair[0].as_u64().unwrap() as u32,
                    pair[1].as_u64().unwrap() as u32,
                )
            })
            .collect()
    }

    #[test]
    fn the_lists_are_the_ones_the_typescript_side_reads() {
        let shared = fixture();

        assert_eq!(HIDDEN.to_vec(), ranges(&shared, "hidden"));
        assert_eq!(QUIET.to_vec(), ranges(&shared, "quiet"));
        assert_eq!(SPACES.to_vec(), ranges(&shared, "spaces"));
        assert_eq!(EMOJI.to_vec(), ranges(&shared, "emoji"));
        assert_eq!(JOINER_SCRIPTS.to_vec(), ranges(&shared, "joinerScripts"));
        assert_eq!(IDEOGRAPHS.to_vec(), ranges(&shared, "ideographs"));
        assert_eq!(DIRECTIONLESS.to_vec(), ranges(&shared, "directionless"));
        assert_eq!(SPACE_SCRIPTS.to_vec(), ranges(&shared, "spaceScripts"));
        assert_eq!(RTL_SCRIPTS.to_vec(), ranges(&shared, "rtlScripts"));
    }

    fn run(cases: &Value, kind: TextKind) {
        for case in cases.as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let spelled = spell(case["text"].as_str().unwrap(), kind);

            assert_eq!(spelled.text, case["plain"].as_str().unwrap(), "{name}");
            assert_eq!(spelled.marks, case["hasMarks"].as_bool().unwrap(), "{name}");
            assert_eq!(spelled.alarm, case["hasAlarm"].as_bool().unwrap(), "{name}");
        }
    }

    #[test]
    fn the_shared_cases_come_out_the_same() {
        let shared = fixture();

        run(&shared["cases"], TextKind::Command);
        run(&shared["file"], TextKind::File);
        run(&shared["prose"], TextKind::Prose);
    }

    #[test]
    fn the_arguments_of_a_call_warn_as_they_do_on_the_typescript_side() {
        for case in fixture()["inputs"].as_array().unwrap() {
            let is_file_write = case["tool"] == FILE_WRITE_TOOL;

            assert_eq!(
                input_alarm(&case["input"], is_file_write),
                case["hasAlarm"],
                "{}",
                case["name"]
            );
        }
    }

    /// The strings the TypeScript test makes from the same seed, and a digest of what each block of them came out as.
    #[test]
    fn random_strings_come_out_as_they_do_on_the_typescript_side() {
        let shared = fixture();
        let random = &shared["random"];
        let number = |key: &str| random[key].as_u64().unwrap() as u32;
        let pool: Vec<char> = random["pool"]
            .as_array()
            .unwrap()
            .iter()
            .map(|code| char::from_u32(code.as_u64().unwrap() as u32).unwrap())
            .collect();
        let mut state = number("seed");
        let mut next = |below: usize| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);

            (state >> 16) as usize % below
        };
        let mut digests = Vec::new();

        for _ in 0..number("blocks") {
            let mut digest: u32 = 0x811C_9DC5;

            for _ in 0..number("perBlock") {
                let text: String = (0..=next(12)).map(|_| pool[next(pool.len())]).collect();

                for kind in [
                    TextKind::Argument,
                    TextKind::Command,
                    TextKind::File,
                    TextKind::Prose,
                ] {
                    let spelled = spell(&text, kind);
                    let codes = spelled.text.chars().map(u32::from);

                    for code in codes.chain([u32::from(spelled.alarm)]) {
                        digest = (digest ^ code).wrapping_mul(0x0100_0193);
                    }
                }
            }

            digests.push(digest);
        }

        assert_eq!(json!(digests), random["digests"]);
    }

    #[test]
    fn the_exact_input_shows_the_marks_of_a_command_only_where_one_is() {
        let spelled = spell_input(
            "",
            &json!({ "command": "rm\u{a0}-rf", "nested": { "note": "a\u{a0}b", "path": ["c\u{a0}d"] }, "note": "10\u{a0}%" }),
        );

        assert!(!spelled.alarm);
        assert_eq!(
            spelled.text,
            "{\n  \"command\": \"rm<U+00A0>-rf\",\n  \"nested\": {\n    \"note\": \"a\u{a0}b\",\n    \"path\": [\n      \"c<U+00A0>d\"\n    ]\n  },\n  \"note\": \"10\u{a0}%\"\n}"
        );
    }

    #[test]
    fn an_input_is_judged_on_its_strings_not_on_its_json() {
        // Written as JSON a carriage return is `\r` and an escape character `\u001b`: nothing there to hide.
        assert!(!spell("{\"a\": \"x\\r\"}", TextKind::Prose).alarm);
        assert!(input_alarm(&json!({ "command": "ls\r" }), false));
        assert!(input_alarm(
            &json!({ "nested": { "list": ["a\u{1b}b"] } }),
            false
        ));
        assert!(input_alarm(&json!({ "key\u{202e}": "value" }), false));
        assert!(input_alarm(&json!(["a\u{202e}"]), false));
        assert!(input_alarm(&json!("a\u{200b}b"), false));
        assert!(!input_alarm(
            &json!({ "note": "line\r\nline", "n": 1, "ok": true, "none": null }),
            false
        ));
        assert!(!input_alarm(
            &json!({ "note": "Gr\u{fc}\u{df}e \u{1f468}\u{200d}\u{1f469}" }),
            false
        ));

        let spelled = spell_input("shell_run", &json!({ "command": "ls\r" }));

        assert!(spelled.alarm);
        assert!(spelled.text.contains("ls\\r"));
    }

    #[test]
    fn a_top_level_content_is_a_file_only_for_a_file_write() {
        let content = json!({ "content": "\u{feff}hello", "path": "a.txt" });
        let inside = json!({ "content": "a\u{feff}b", "path": "a.txt" });

        assert!(!input_alarm(&content, true));
        assert!(!spell_input(FILE_WRITE_TOOL, &content).alarm);
        assert!(input_alarm(&inside, true));
        // Any other tool's `content` is words: the mark at its start is unexplained.
        assert!(input_alarm(&content, false));
        assert!(spell_input("some_server_tool", &content).alarm);
        // Only the top level is a file's.
        assert!(input_alarm(
            &json!({ "content": { "content": "\u{feff}x" } }),
            true
        ));
    }

    #[test]
    fn the_arabic_marks_above_a_number_are_drawn_not_hidden() {
        let drawn = spell("\u{627}\u{890} 1\u{891}", TextKind::Command);

        assert!(!drawn.marks);
        assert!(!input_alarm(&json!({ "a": "\u{890}1" }), false));
    }

    #[test]
    fn a_typed_mark_is_not_a_mark() {
        let typed = spell("<U+202E>", TextKind::Command);
        let real = spell("\u{202e}", TextKind::Command);

        assert!(!typed.marks);
        assert!(real.alarm);
        assert_ne!(typed.text, real.text);
    }
}

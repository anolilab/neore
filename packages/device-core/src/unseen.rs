//! Text a person approves must read as what runs. A command or a file can hold characters that draw nothing or turn the direction
//! of the text around them (a right-to-left override, a zero-width space, a byte order mark), so what is on the screen is not what
//! the shell reads. [`spell`] writes each of them out where it stands, as `<U+202E>`, and says whether the text needs a warning.
//! It is for display only: the text that runs, is hashed or is signed is never the spelled one.
//!
//! The TypeScript twin is `packages/ai/src/utils/unseen-text.ts`. Both keep their lists in `tests/common/unseen_text.json`, and the
//! tests of both check their own against it and run its cases. Change the rule in both.
//!
//! A mark is an ALARM unless something in the text explains it: a zero width joiner between emoji, an emoji selector after an emoji
//! (or a keycap base), the tag letters of the three subdivision flags and, in a file or prose, a `\r\n` draw what they should
//! and are left as they are. A joiner or non-joiner between two letters of a script that writes them (Persian, Indic, Khmer, ...),
//! an ideographic variation selector after an ideograph, a look-alike that draws nothing (the braille blank, musical null
//! noteheads), a private use character, a look-alike space in a command or a path, and a byte order mark at the very start of a
//! file are spelled but QUIET: they raise no warning. Everything else is an alarm, and so is a lone carriage return. (An unpaired
//! surrogate cannot be in a Rust string; the TypeScript side spells it quietly.)

/// What the text is: a command or a path (a carriage return and a look-alike space matter), a file's content (a `\r\n` is a line, and a
/// byte order mark at its very start is ordinary), or prose such as a plan (a `\r\n` is a line; spaces are the writer's own).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextKind {
    Command,
    File,
    Prose,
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
const LEFT_TO_RIGHT_MARK: u32 = 0x200E;
const RIGHT_TO_LEFT_MARK: u32 = 0x200F;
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

fn is_joiner_script(letter: Option<&char>) -> bool {
    letter.is_some_and(|&letter| within(&JOINER_SCRIPTS, letter as u32))
}

fn is_in(table: &[(u32, u32)], letter: Option<&char>) -> bool {
    letter.is_some_and(|&letter| within(table, letter as u32))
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

/// `file_start`: the place (in characters) where a byte order mark is the start of a file's content.
fn kind_of(
    letters: &[char],
    at: usize,
    in_flag: &[bool],
    kind: TextKind,
    file_start: Option<usize>,
) -> Kind {
    let code = letters[at] as u32;
    let before = at.checked_sub(1).and_then(|i| letters.get(i));
    let after = letters.get(at + 1);

    if in_flag[at] {
        return Kind::Plain;
    }

    if code == ZWJ {
        // A joiner between emoji, the first of which may carry its own emoji selector, joins them into one picture.
        let base = match before {
            Some(&selector) if is_emoji_selector(selector as u32) => {
                at.checked_sub(2).and_then(|i| letters.get(i))
            }
            other => other,
        };

        if is_emoji(base) && is_emoji(after) {
            return Kind::Plain;
        }
    }

    if is_emoji_selector(code) {
        let keycap = before.is_some_and(|&b| matches!(b, '#' | '*' | '0'..='9'))
            && after.is_some_and(|&a| a as u32 == KEYCAP);

        if is_emoji(before) || keycap {
            return Kind::Plain;
        }
    }

    if code == ZWJ || code == ZWNJ {
        // Between two letters of a script that uses them; in prose one such letter is enough (a Persian suffix after a Latin word,
        // an old Malayalam joiner before a space).
        let near = [is_joiner_script(before), is_joiner_script(after)];

        return if near.iter().all(|&near| near)
            || (kind == TextKind::Prose && near.iter().any(|&near| near))
        {
            Kind::Quiet
        } else {
            Kind::Alarm
        };
    }

    // In prose a zero-width space between Thai or Khmer words, or a direction mark by Hebrew or Arabic letters, is ordinary.
    let word_script: Option<&[(u32, u32)]> = match code {
        ZERO_WIDTH_SPACE => Some(&SPACE_SCRIPTS),
        LEFT_TO_RIGHT_MARK | RIGHT_TO_LEFT_MARK => Some(&RTL_SCRIPTS),
        _ => None,
    };

    if kind == TextKind::Prose
        && word_script.is_some_and(|table| is_in(table, before) || is_in(table, after))
    {
        return Kind::Quiet;
    }

    // Look-alikes and private use say nothing about what runs; a space that is not one only matters in a command or a path; a file
    // that starts with a byte order mark is an ordinary file.
    if within(&QUIET, code)
        || (kind == TextKind::Command && within(&SPACES, code))
        || (file_start == Some(at) && code == BYTE_ORDER_MARK)
    {
        return Kind::Quiet;
    }

    let ideograph_selector =
        (0xE0100..=0xE01EF).contains(&code) || (0xFE00..=0xFE0D).contains(&code);

    if ideograph_selector && before.is_some_and(|&b| within(&IDEOGRAPHS, b as u32)) {
        return Kind::Quiet;
    }

    Kind::Alarm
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
    let in_flag = flag_tags(&letters);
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
            && (text_kind == TextKind::Command || !within(&SPACES, code))
        {
            kind_of(&letters, index, &in_flag, text_kind, file_start)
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
/// file write is a file's (a byte order mark at its start is ordinary). Any other tool's `content`, an MCP server's included, is prose.
pub fn input_alarm(input: &serde_json::Value, file_write: bool) -> bool {
    fn visit(value: &serde_json::Value, kind: TextKind) -> bool {
        match value {
            serde_json::Value::String(text) => holds_alarm(text, kind),
            serde_json::Value::Array(entries) => {
                entries.iter().any(|entry| visit(entry, TextKind::Prose))
            }
            serde_json::Value::Object(entries) => entries.iter().any(|(key, entry)| {
                holds_alarm(key, TextKind::Prose) || visit(entry, TextKind::Prose)
            }),
            _ => false,
        }
    }

    match input {
        serde_json::Value::Object(entries) => entries.iter().any(|(key, entry)| {
            let kind = if file_write && key == "content" {
                TextKind::File
            } else {
                TextKind::Prose
            };

            holds_alarm(key, TextKind::Prose) || visit(entry, kind)
        }),
        other => visit(other, TextKind::Prose),
    }
}

/// The arguments of a call, as the "exact input" of a prompt shows them (prose: the strings in it are the agent's words). The text is
/// the arguments written as JSON and every mark in it written out; whether it warns is `input_alarm`'s word, judged on the strings
/// themselves. The `content` of a `fs_write` is a file's: a byte order mark at its start is ordinary, and is written out without a warning.
pub fn spell_input(tool: &str, input: &serde_json::Value) -> Spelled {
    const BEFORE_CONTENT: &str = "\n  \"content\": \"";

    let text = serde_json::to_string_pretty(input).unwrap_or_default();
    let file_write = tool == FILE_WRITE_TOOL;
    let starts_with_mark = file_write
        && input
            .get("content")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|content| content.starts_with('\u{feff}'));
    let file_start = starts_with_mark
        .then(|| text.find(&format!("{BEFORE_CONTENT}\u{feff}")))
        .flatten()
        .map(|at| text[..at].chars().count() + BEFORE_CONTENT.chars().count());
    let mut out = Spelled::default();

    spellings(&text, TextKind::Prose, file_start, |_, kind, written| {
        add(&mut out, kind, written);
    });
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
pub(crate) const HIDDEN: [(u32, u32); 27] = [
    (0x0, 0x8),
    (0xB, 0x1F),
    (0x7F, 0xA0),
    (0xAD, 0xAD),
    (0x34F, 0x34F),
    (0x61C, 0x61C),
    (0x115F, 0x1160),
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
    (0xFFF0, 0xFFFB),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D159, 0x1D15A),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
    (0xF0000, 0xFFFFD),
    (0x100000, 0x10FFFD),
];

/// The ones among them that are always spelled without a warning: look-alikes that draw nothing, and private use.
pub(crate) const QUIET: [(u32, u32); 5] = [
    (0x2800, 0x2800),
    (0xE000, 0xF8FF),
    (0x1D159, 0x1D15A),
    (0xF0000, 0xFFFFD),
    (0x100000, 0x10FFFD),
];

/// Look-alike spaces: spelled in a command or a path only, never in prose or a file.
pub(crate) const SPACES: [(u32, u32); 5] = [
    (0xA0, 0xA0),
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

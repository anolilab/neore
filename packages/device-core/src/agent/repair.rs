//! The repair of a tool call that is nearly right: a name in the wrong case or a common other name, and an argument of a
//! different JSON type than the tool's schema asks for. It repairs and never judges: whatever it cannot repair passes through
//! as sent, and the tool gives the answer it gives today.
//!
//! The rules are narrow on purpose:
//!
//! - A name is matched exactly, then ignoring case, then by the short table [`ALIASES`]; a later step runs only when the
//!   earlier one found nothing, and a step that finds two tools is no match.
//! - An argument changes only where the tool's own schema names one plain `type` and the value sent is the other spelling of it:
//!   an integer or number in a string, `"true"` or `"false"`, an object or array inside a JSON string, a whole number written
//!   with a fraction (`10.0`), and `null` for a property the schema does not require (the property is dropped).
//! - No string is ever made or changed, and a property named like a place or a command (`GUARDED`) is not touched at all, so a
//!   path, a command or a patch reaches the tool exactly as the model sent it.
//! - Every change is told to the model, in one line added to the result of the call ([`Fixes::note`]).

use std::sync::Arc;

use serde_json::{Map, Value};

use super::tools::{Tool, Tools};

/// Other names models give a tool, by the built-in tool they mean. The keys are lower case. A name here is looked at only when
/// no offered tool is named so (ignoring case), and it counts only when exactly one of the targets is offered. The shell tool is
/// `bash` or `powershell` by platform, so `bash` reaches `powershell` where that is the tool. A connected server's tools are
/// named `<server>__<tool>`, so no alias can reach one.
const ALIASES: &[(&str, &[&str])] = &[
    ("shell", &["bash", "powershell"]),
    ("sh", &["bash", "powershell"]),
    ("terminal", &["bash", "powershell"]),
    ("run_command", &["bash", "powershell"]),
    ("run_shell", &["bash", "powershell"]),
    ("execute_command", &["bash", "powershell"]),
    ("bash", &["powershell"]),
    ("read", &["read_file"]),
    ("cat", &["read_file"]),
    ("view_file", &["read_file"]),
    ("open_file", &["read_file"]),
    ("write", &["write_file"]),
    ("create_file", &["write_file"]),
    ("edit", &["edit_file"]),
    ("str_replace", &["edit_file"]),
    ("ls", &["list"]),
    ("list_dir", &["list"]),
    ("list_files", &["list"]),
    ("list_directory", &["list"]),
    ("grep", &["search"]),
    ("glob", &["find_files"]),
];

/// Properties that are never changed, by their name, at any depth: what names a place, a command or a patch. A null for one of
/// them stays a null, and one that holds text stays as sent (a string is never changed anyway).
const GUARDED: &[&str] = &[
    "path",
    "paths",
    "file",
    "file_path",
    "filepath",
    "filename",
    "cwd",
    "dir",
    "directory",
    "folder",
    "root",
    "command",
    "cmd",
    "script",
    "patch",
    "diff",
];

/// How deep into a value the repair goes.
const DEPTH: usize = 6;

/// How many changed arguments a note names before it says how many more there were.
const NOTED: usize = 4;

/// The longest piece of a sent value a note repeats.
const SHOWN: usize = 24;

/// How a call's name came to a tool.
pub(super) struct Found<'a> {
    pub(super) tool: &'a Arc<dyn Tool>,
    /// Whether the name was not the tool's own.
    pub(super) changed: bool,
}

/// The tool a model named: the exact name, else the only tool that differs in case (and surrounding blanks), else the only
/// tool the alias table names for it.
pub(super) fn resolve<'a>(tools: &'a Tools, name: &str) -> Option<Found<'a>> {
    let named = |wanted: &dyn Fn(&str) -> bool| -> Vec<&'a Arc<dyn Tool>> {
        tools
            .iter()
            .filter(|tool| wanted(&tool.spec().name))
            .collect()
    };
    let only = |found: Vec<&'a Arc<dyn Tool>>| match found.as_slice() {
        [one] => Some(*one),
        _ => None,
    };

    if let Some(tool) = named(&|candidate| candidate == name).first() {
        return Some(Found {
            tool,
            changed: false,
        });
    }

    let trimmed = name.trim();

    if let Some(tool) = only(named(&|candidate| candidate.eq_ignore_ascii_case(trimmed))) {
        return Some(Found {
            tool,
            changed: true,
        });
    }

    // Two tools that differ only in case are two answers: the model is asked to choose, not guessed for.
    if !named(&|candidate| candidate.eq_ignore_ascii_case(trimmed)).is_empty() {
        return None;
    }

    let lower = trimmed.to_ascii_lowercase();
    let (_, targets) = ALIASES.iter().find(|(alias, _)| *alias == lower)?;

    only(named(&|candidate| targets.contains(&candidate))).map(|tool| Found {
        tool,
        changed: true,
    })
}

/// What was changed in a call, for the line the model reads.
#[derive(Default)]
pub(super) struct Fixes {
    /// `(name sent, name of the tool)` when the name was not the tool's own.
    name: Option<(String, String)>,
    /// One phrase for each argument changed.
    arguments: Vec<String>,
}

impl Fixes {
    pub(super) fn of_name(sent: &str, tool: &str) -> Fixes {
        Fixes {
            name: Some((shorten(sent.trim()), tool.to_owned())),
            arguments: Vec::new(),
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.name.is_none() && self.arguments.is_empty()
    }

    /// The one short line the result of the call ends with. `None` when nothing was changed.
    pub(super) fn note(&self) -> Option<String> {
        if self.is_empty() {
            return None;
        }

        let mut parts = Vec::new();

        if let Some((sent, tool)) = &self.name {
            parts.push(format!("called as {sent}; ran as {tool}"));
        }

        if !self.arguments.is_empty() {
            let more = self.arguments.len().saturating_sub(NOTED);
            let mut shown = self.arguments[..self.arguments.len() - more].join(", ");

            if more > 0 {
                shown.push_str(&format!(", and {more} more"));
            }

            parts.push(format!("arguments read as the schema asks: {shown}"));
        }

        Some(format!("[{}]", parts.join("; ")))
    }
}

/// `input` made to fit `schema` where that is unambiguous, and what was changed. A value that already fits, a schema that is
/// not one plain type and anything else are left as they are.
pub(super) fn coerce(schema: &Value, input: Value, fixes: &mut Fixes) -> Value {
    fit(schema, input, "", 0, fixes)
}

fn is_guarded(key: &str) -> bool {
    GUARDED
        .iter()
        .any(|guarded| guarded.eq_ignore_ascii_case(key))
}

/// The one plain `type` a schema names. A schema that offers a choice (`anyOf`, `oneOf`, `allOf`, `enum`, `const`, a `$ref`, a
/// list of types) is not plain, and is never used to change a value.
fn plain_type(schema: &Value) -> Option<&str> {
    let object = schema.as_object()?;

    if ["anyOf", "oneOf", "allOf", "not", "enum", "const", "$ref"]
        .iter()
        .any(|key| object.contains_key(*key))
    {
        return None;
    }

    object.get("type")?.as_str()
}

/// Whether a property's schema says, in one plain type, that `null` is no value of it. A schema that offers a choice, names no
/// type, names `null` or says `nullable` may mean the `null` (on a connected tool it can mean "clear this"), so it keeps it.
fn refuses_null(property: &Value) -> bool {
    property.get("nullable") != Some(&Value::Bool(true))
        && plain_type(property).is_some_and(|wanted| wanted != "null")
}

fn shorten(text: &str) -> String {
    let mut shown: String = text.chars().take(SHOWN).collect();

    if text.chars().count() > SHOWN {
        shown.push('…');
    }

    shown
}

fn fit(schema: &Value, value: Value, at: &str, depth: usize, fixes: &mut Fixes) -> Value {
    if depth > DEPTH {
        return value;
    }

    let Some(wanted) = plain_type(schema) else {
        return value;
    };
    let label = if at.is_empty() { "the call" } else { at };
    let value = match (wanted, value) {
        ("integer", Value::String(text)) => match whole(&text) {
            Some(number) => {
                fixes
                    .arguments
                    .push(format!("{label} \"{}\" as {number}", shorten(&text)));

                Value::from(number)
            }
            None => Value::String(text),
        },
        ("integer", Value::Number(number)) if number.is_f64() => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9.0e15 => {
                let whole = float as i64;

                fixes.arguments.push(format!("{label} {number} as {whole}"));

                Value::from(whole)
            }
            _ => Value::Number(number),
        },
        ("number", Value::String(text)) => match decimal(&text) {
            Some(number) => {
                fixes
                    .arguments
                    .push(format!("{label} \"{}\" as {number}", shorten(&text)));

                Value::from(number)
            }
            None => Value::String(text),
        },
        ("boolean", Value::String(text)) if text == "true" || text == "false" => {
            fixes
                .arguments
                .push(format!("{label} \"{text}\" as {text}"));

            Value::Bool(text == "true")
        }
        ("object", Value::String(text)) => match parsed(&text, '{') {
            Some(object) => {
                fixes
                    .arguments
                    .push(format!("{label} (JSON text) as an object"));

                object
            }
            None => Value::String(text),
        },
        ("array", Value::String(text)) => match parsed(&text, '[') {
            Some(array) => {
                fixes
                    .arguments
                    .push(format!("{label} (JSON text) as a list"));

                array
            }
            None => Value::String(text),
        },
        (_, value) => value,
    };

    match value {
        Value::Object(map) if wanted == "object" => {
            Value::Object(fit_properties(schema, map, at, depth, fixes))
        }
        Value::Array(items) if wanted == "array" => {
            let Some(item_schema) = schema.get("items") else {
                return Value::Array(items);
            };
            let at = format!("{label}[]");

            Value::Array(
                items
                    .into_iter()
                    .map(|item| fit(item_schema, item, &at, depth + 1, fixes))
                    .collect(),
            )
        }
        other => other,
    }
}

fn fit_properties(
    schema: &Value,
    map: Map<String, Value>,
    at: &str,
    depth: usize,
    fixes: &mut Fixes,
) -> Map<String, Value> {
    let properties = schema.get("properties").and_then(Value::as_object);
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut fitted = Map::new();

    for (key, value) in map {
        if is_guarded(&key) {
            fitted.insert(key, value);

            continue;
        }

        let Some(property) = properties.and_then(|properties| properties.get(&key)) else {
            fitted.insert(key, value);

            continue;
        };

        let label = if at.is_empty() {
            key.clone()
        } else {
            format!("{at}.{key}")
        };

        if value.is_null() && !required.contains(&key.as_str()) && refuses_null(property) {
            fixes.arguments.push(format!("{label} null, left out"));

            continue;
        }

        fitted.insert(key, fit(property, value, &label, depth + 1, fixes));
    }

    fitted
}

/// A whole number written only with digits and a minus sign: no plus, no blanks, no leading zeros, no exponent, no fraction.
fn whole(text: &str) -> Option<i64> {
    let digits = text.strip_prefix('-').unwrap_or(text);

    if digits.is_empty()
        || !digits.bytes().all(|byte| byte.is_ascii_digit())
        || (digits.len() > 1 && digits.starts_with('0'))
        || text == "-0"
    {
        return None;
    }

    text.parse().ok()
}

/// A plain decimal number: `whole` with an optional fraction of digits.
fn decimal(text: &str) -> Option<f64> {
    let (integer, fraction) = text.split_once('.').unwrap_or((text, "0"));

    if fraction.is_empty() || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    // The integer part is judged as a whole number is, except that a minus before a zero is a number with a fraction.
    let integer_ok = whole(integer).is_some() || integer == "-0";

    if !integer_ok {
        return None;
    }

    text.parse::<f64>().ok().filter(|number| number.is_finite())
}

/// What a string holds when it is, whole, JSON of the kind its first character says. Nothing is mended: text that is not
/// valid JSON stays the string it was.
fn parsed(text: &str, first: char) -> Option<Value> {
    let trimmed = text.trim();

    if !trimmed.starts_with(first) {
        return None;
    }

    serde_json::from_str::<Value>(trimmed).ok().filter(|value| {
        if first == '{' {
            value.is_object()
        } else {
            value.is_array()
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use serde_json::json;

    use super::*;
    use crate::agent::provider::ToolSpec;
    use crate::agent::tools::Ctx;

    struct Named(&'static str);

    impl Tool for Named {
        fn spec(&self) -> ToolSpec {
            ToolSpec {
                name: self.0.into(),
                description: String::new(),
                schema: json!({}),
            }
        }

        fn run(&self, _: &Ctx, _: Value, _: &AtomicBool) -> Result<String, String> {
            Ok(String::new())
        }
    }

    fn offered(names: &[&'static str]) -> Tools {
        names
            .iter()
            .map(|name| Arc::new(Named(name)) as Arc<dyn Tool>)
            .collect()
    }

    fn resolved(tools: &Tools, name: &str) -> Option<(String, bool)> {
        resolve(tools, name).map(|found| (found.tool.spec().name, found.changed))
    }

    fn schema() -> Value {
        json!({ "type": "object", "properties": {
            "path": { "type": "string" },
            "limit": { "type": "integer", "minimum": 1 },
            "ratio": { "type": "number" },
            "replace_all": { "type": "boolean" },
            "options": { "type": "object", "properties": { "depth": { "type": "integer" } } },
            "tags": { "type": "array", "items": { "type": "integer" } },
            "note": { "type": "string" },
        }, "required": ["path"] })
    }

    fn fixed(input: Value) -> (Value, Fixes) {
        let mut fixes = Fixes::default();
        let value = coerce(&schema(), input, &mut fixes);

        (value, fixes)
    }

    #[test]
    fn a_name_is_exact_then_case_then_alias() {
        let tools = offered(&["read_file", "bash", "list"]);

        assert_eq!(resolved(&tools, "bash"), Some(("bash".into(), false)));
        assert_eq!(resolved(&tools, "Bash"), Some(("bash".into(), true)));
        assert_eq!(
            resolved(&tools, " READ_FILE "),
            Some(("read_file".into(), true))
        );
        assert_eq!(resolved(&tools, "shell"), Some(("bash".into(), true)));
        assert_eq!(resolved(&tools, "LS"), Some(("list".into(), true)));
        assert_eq!(resolved(&tools, "read"), Some(("read_file".into(), true)));
    }

    #[test]
    fn an_unknown_name_and_a_tool_that_is_not_offered_are_no_match() {
        let tools = offered(&["read_file", "bash"]);

        assert!(resolve(&tools, "deploy").is_none());
        // `list` is not offered, so its alias reaches nothing.
        assert!(resolve(&tools, "ls").is_none());
        assert!(resolve(&tools, "grep").is_none());
        assert!(resolve(&tools, "").is_none());
    }

    #[test]
    fn the_shell_alias_reaches_whichever_shell_is_offered() {
        assert_eq!(
            resolved(&offered(&["powershell"]), "shell"),
            Some(("powershell".into(), true))
        );
        assert_eq!(
            resolved(&offered(&["powershell"]), "bash"),
            Some(("powershell".into(), true))
        );
        // Where bash is the tool, the name `powershell` is not an alias of it.
        assert!(resolve(&offered(&["bash"]), "powershell").is_none());
    }

    #[test]
    fn two_shells_offered_make_an_alias_ambiguous() {
        let tools = offered(&["bash", "powershell"]);

        assert!(resolve(&tools, "shell").is_none());
        assert_eq!(resolved(&tools, "Bash"), Some(("bash".into(), true)));
    }

    #[test]
    fn two_tools_that_differ_only_in_case_are_never_guessed_between() {
        let clash = offered(&["Grep", "GREP"]);

        assert_eq!(resolved(&clash, "GREP"), Some(("GREP".into(), false)));
        assert!(resolve(&clash, "grep").is_none());
        // Not the alias either: the model is told the names and chooses.
        assert!(resolve(&offered(&["Search", "SEARCH", "search_files"]), "search").is_none());
    }

    #[test]
    fn an_exact_name_beats_an_alias_and_a_case_match_beats_an_alias() {
        // A tool that is really named `read` is not read as `read_file`.
        let tools = offered(&["read", "read_file"]);

        assert_eq!(resolved(&tools, "read"), Some(("read".into(), false)));
        assert_eq!(resolved(&tools, "READ"), Some(("read".into(), true)));
    }

    #[test]
    fn a_connected_tool_is_never_reached_by_an_alias() {
        let tools = offered(&["github__read", "read_file"]);

        assert_eq!(resolved(&tools, "read"), Some(("read_file".into(), true)));
        assert!(resolve(&offered(&["github__read"]), "read").is_none());
    }

    #[test]
    fn strings_become_the_number_or_boolean_the_schema_asks_for() {
        let (value, fixes) = fixed(json!({
            "path": "src/a.rs", "limit": "10", "ratio": "0.5", "replace_all": "true",
        }));

        assert_eq!(
            value,
            json!({ "path": "src/a.rs", "limit": 10, "ratio": 0.5, "replace_all": true })
        );
        assert_eq!(fixes.arguments.len(), 3);
    }

    #[test]
    fn a_whole_number_written_with_a_fraction_is_an_integer() {
        let (value, _) = fixed(json!({ "path": "a", "limit": 10.0 }));

        assert_eq!(value["limit"], json!(10));
        assert!(value["limit"].is_i64());

        // Not whole: left for the tool to refuse.
        let (value, fixes) = fixed(json!({ "path": "a", "limit": 10.5 }));

        assert_eq!(value["limit"], json!(10.5));
        assert!(fixes.is_empty());
    }

    #[test]
    fn a_string_that_is_not_plainly_a_number_or_a_boolean_is_left_alone() {
        for text in [
            "1e3", " 10", "10 ", "+10", "010", "10.0", "-0", "", "ten", "0x10",
        ] {
            let (value, fixes) = fixed(json!({ "path": "a", "limit": text }));

            assert_eq!(value["limit"], json!(text), "{text:?}");
            assert!(fixes.is_empty(), "{text:?}");
        }

        for text in ["True", "TRUE", "yes", "1", " true"] {
            let (value, _) = fixed(json!({ "path": "a", "replace_all": text }));

            assert_eq!(value["replace_all"], json!(text), "{text:?}");
        }

        for text in ["1e3", "+1", ".5", "1.", "NaN", "inf"] {
            let (value, _) = fixed(json!({ "path": "a", "ratio": text }));

            assert_eq!(value["ratio"], json!(text), "{text:?}");
        }
    }

    #[test]
    fn negative_numbers_and_zero_read_as_written() {
        let (value, _) = fixed(json!({ "path": "a", "limit": "-5", "ratio": "-0.25" }));

        assert_eq!(value["limit"], json!(-5));
        assert_eq!(value["ratio"], json!(-0.25));

        let (value, _) = fixed(json!({ "path": "a", "limit": "0", "ratio": "-0.5" }));

        assert_eq!(value["limit"], json!(0));
        assert_eq!(value["ratio"], json!(-0.5));
    }

    #[test]
    fn json_text_becomes_the_object_or_list_the_schema_asks_for() {
        let (value, fixes) = fixed(json!({
            "path": "a",
            "options": "{\"depth\": \"3\"}",
            "tags": "[1, \"2\"]",
        }));

        // What was inside is read by the same rules, one level further in.
        assert_eq!(value["options"], json!({ "depth": 3 }));
        assert_eq!(value["tags"], json!([1, 2]));
        assert_eq!(fixes.arguments.len(), 4);
    }

    #[test]
    fn json_text_of_the_wrong_kind_or_not_json_is_left_alone() {
        let (value, fixes) = fixed(json!({
            "path": "a", "options": "[1]", "tags": "{\"a\":1}",
        }));

        assert_eq!(value["options"], json!("[1]"));
        assert_eq!(value["tags"], json!("{\"a\":1}"));
        assert!(fixes.is_empty());

        let (value, _) = fixed(json!({ "path": "a", "options": "{'depth': 3}", "tags": "[1, 2," }));

        assert_eq!(value["options"], json!("{'depth': 3}"));
        assert_eq!(value["tags"], json!("[1, 2,"));
    }

    #[test]
    fn null_for_an_optional_property_is_left_out_and_for_a_required_one_it_is_kept() {
        let (value, fixes) = fixed(json!({ "path": "a", "limit": null, "note": null }));

        assert_eq!(value, json!({ "path": "a" }));
        assert_eq!(fixes.arguments.len(), 2);

        let (value, fixes) = fixed(json!({ "path": null }));

        assert_eq!(value, json!({ "path": null }));
        assert!(fixes.is_empty());
    }

    #[test]
    fn a_null_a_schema_may_mean_is_kept() {
        for property in [
            json!({ "type": ["string", "null"] }),
            json!({ "anyOf": [{ "type": "string" }, { "type": "null" }] }),
            json!({ "type": "string", "nullable": true }),
            json!({ "type": "null" }),
            json!({}),
            json!({ "$ref": "#/$defs/n" }),
        ] {
            let schema = json!({ "type": "object", "properties": { "n": property } });
            let mut fixes = Fixes::default();
            let value = coerce(&schema, json!({ "n": null }), &mut fixes);

            assert_eq!(value, json!({ "n": null }), "{schema}");
            assert!(fixes.is_empty(), "{schema}");
        }
    }

    #[test]
    fn a_note_names_a_few_changes_and_counts_the_rest() {
        let schema = json!({ "type": "array", "items": { "type": "boolean" } });
        let mut fixes = Fixes::default();
        let value = coerce(&schema, json!(vec!["true"; 50]), &mut fixes);

        assert_eq!(value, json!(vec![true; 50]));

        let note = fixes.note().unwrap();

        assert!(note.ends_with(", and 46 more]"), "{note}");
        assert!(note.len() < 200, "{note}");
    }

    #[test]
    fn a_value_is_never_made_into_a_string_and_a_string_is_never_changed() {
        let (value, fixes) = fixed(json!({
            "path": 12, "note": 5, "limit": 3,
        }));

        assert_eq!(value, json!({ "path": 12, "note": 5, "limit": 3 }));
        assert!(fixes.is_empty());

        let text = "  line one\r\n\ttwo \"3\" 10 true {\"a\":1}  ";
        let (value, _) = fixed(json!({ "path": "a", "note": text }));

        assert_eq!(value["note"], json!(text));
    }

    #[test]
    fn a_property_that_names_a_place_or_a_command_is_never_touched() {
        let schema = json!({ "type": "object", "properties": {
            "path": { "type": "integer" },
            "command": { "type": "object" },
            "patch": { "type": "array" },
            "cwd": { "type": "string" },
            "n": { "type": "integer" },
        } });
        let mut fixes = Fixes::default();
        let input =
            json!({ "path": "12", "command": "{\"a\": 1}", "patch": "[1]", "cwd": null, "n": "4" });
        let value = coerce(&schema, input, &mut fixes);

        assert_eq!(
            value,
            json!({ "path": "12", "command": "{\"a\": 1}", "patch": "[1]", "cwd": null, "n": 4 })
        );
        assert_eq!(fixes.arguments.len(), 1);

        // Also inside what was sent as text, and whatever the key's case.
        let schema = json!({ "type": "object", "properties": {
            "changes": { "type": "array", "items": { "type": "object", "properties": {
                "Path": { "type": "integer" }, "size": { "type": "integer" },
            } } },
        } });
        let mut fixes = Fixes::default();
        let value = coerce(
            &schema,
            json!({ "changes": "[{\"Path\": \"7\", \"size\": \"8\"}]" }),
            &mut fixes,
        );

        assert_eq!(value, json!({ "changes": [{ "Path": "7", "size": 8 }] }));
    }

    #[test]
    fn a_list_sent_as_text_keeps_every_string_inside_it_byte_for_byte() {
        let schema = json!({ "type": "object", "properties": {
            "changes": { "type": "array", "items": { "type": "object", "properties": {
                "path": { "type": "string" },
                "content": { "type": "string" },
            } } },
        } });
        let inner = json!([{ "path": "../x/a.rs", "content": "  1\n\"2\" true \u{202e}\t" }]);
        let mut fixes = Fixes::default();
        let value = coerce(&schema, json!({ "changes": inner.to_string() }), &mut fixes);

        assert_eq!(value, json!({ "changes": inner }));
        assert_eq!(fixes.arguments.len(), 1);
    }

    #[test]
    fn a_schema_that_is_not_one_plain_type_changes_nothing() {
        for property in [
            json!({ "anyOf": [{ "type": "integer" }, { "type": "string" }] }),
            json!({ "type": ["integer", "string"] }),
            json!({ "type": "integer", "enum": [1, 2] }),
            json!({ "$ref": "#/$defs/n" }),
            json!({ "type": "integer", "const": 1 }),
            json!({}),
        ] {
            let schema = json!({ "type": "object", "properties": { "n": property } });
            let mut fixes = Fixes::default();
            let value = coerce(&schema, json!({ "n": "1" }), &mut fixes);

            assert_eq!(value, json!({ "n": "1" }));
            assert!(fixes.is_empty());
        }
    }

    #[test]
    fn a_call_that_already_fits_comes_back_equal_with_no_note() {
        let input = json!({
            "path": "src/a.rs", "limit": 10, "ratio": 0.5, "replace_all": false,
            "options": { "depth": 3 }, "tags": [1, 2], "note": "10",
            "extra": "left as it is",
        });
        let (value, fixes) = fixed(input.clone());

        assert_eq!(value, input);
        assert!(fixes.is_empty());
        assert_eq!(fixes.note(), None);
    }

    #[test]
    fn a_property_the_schema_does_not_name_is_kept() {
        let (value, fixes) = fixed(json!({ "path": "a", "other": "5", "gone": null }));

        assert_eq!(value, json!({ "path": "a", "other": "5", "gone": null }));
        assert!(fixes.is_empty());
    }

    #[test]
    fn the_note_is_one_short_line_that_says_what_changed() {
        let mut fixes = Fixes::of_name("Shell", "bash");

        assert_eq!(
            fixes.note().as_deref(),
            Some("[called as Shell; ran as bash]")
        );

        let schema =
            json!({ "type": "object", "properties": { "timeout": { "type": "integer" } } });

        coerce(&schema, json!({ "timeout": "30" }), &mut fixes);

        let note = fixes.note().expect("two things changed");

        assert!(
            note.starts_with("[called as Shell; ran as bash; "),
            "{note}"
        );
        assert!(note.contains("timeout \"30\" as 30"), "{note}");
        assert!(!note.contains('\n'));

        let long = "x".repeat(300);

        assert!(Fixes::of_name(&long, "bash").note().unwrap().len() < 100);
    }

    #[test]
    fn a_deeply_nested_value_is_left_after_a_depth() {
        let mut schema = json!({ "type": "integer" });
        let mut value = json!("5");

        for _ in 0..12 {
            schema = json!({ "type": "object", "properties": { "a": schema } });
            value = json!({ "a": value });
        }

        let mut fixes = Fixes::default();
        let out = coerce(&schema, value.clone(), &mut fixes);

        assert_eq!(out, value);
        assert!(fixes.is_empty());
    }
}

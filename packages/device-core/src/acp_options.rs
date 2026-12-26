//! Which of a coding agent's options may answer "allow once".
//!
//! The kind does not say how far an option reaches: a request to leave plan mode can offer "approve edits by hand", "accept
//! edits" and "bypass permissions" as the same kind, in any order. An option that ends the agent's permission checks is never
//! an answer, from the window or from another device, and with no other allow the request can only be declined.
//!
//! This reads what the agent calls its option (id and name): one that hides what it does cannot be told by this. The desktop
//! and the backend offer options by the same rule (`packages/ai/src/utils/permission-options.ts`), pinned to this one by
//! `tests/common/permission_options.json`.

use std::collections::HashSet;

use crate::acp_permission::OfferedOption;

/// Ends the checks by itself, on a plan. Looked for with nothing but letters left, so a break inside the word hides nothing.
const BYPASS: &[&str] = &[
    "autopilot",
    "bypass",
    "dangerously",
    "fullaccess",
    "unrestricted",
    "yolo",
];
/// The same for any other request, whose option can be named after the command it asks for: few, and in the name only whole
/// phrases.
const BYPASS_ID_ANYWHERE: &[&str] = &["bypass", "fullaccess", "yolo"];
const BYPASS_ANYWHERE: &[&str] = &[
    "bypassallapproval",
    "bypassallpermission",
    "bypassapproval",
    "bypasspermission",
];
/// "without asking", "skip all the checks", "never prompt": one of the first, and soon after it a word that begins with one of
/// the second.
const ENDS: &[&str] = &[
    "disable", "disabled", "dont", "ignore", "never", "no", "not", "off", "omit", "remove", "skip",
    "skipping", "stop", "suppress", "without",
];
const CHECKS: &[&str] = &[
    "approv",
    "ask",
    "check",
    "confirm",
    "permission",
    "prompt",
    "question",
];
/// "allow all", "trust everything", "run any command": unless it is edits that are meant.
const GRANTS: &[&str] = &[
    "accept", "allow", "approve", "execute", "grant", "run", "trust",
];
const EVERYTHING: &[&str] = &["all", "any", "anything", "every", "everything"];
const EDITS: &[&str] = &["change", "edit", "file"];
const WIDE: &[&str] = &["always", "anything", "everything", "rest", "session"];
/// Kinds of call whose options can be named after the command, the file or the search they ask for.
const NAMED_AFTER_THE_CALL: &[&str] = &[
    "delete", "edit", "execute", "fetch", "move", "read", "search",
];

const WITHIN: usize = 3;

/// The words of an id or a name, `camelCase` taken apart, in lower case.
fn words_of(text: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut after_lower = false;

    for letter in text
        .chars()
        .filter(|letter| !matches!(letter, '\'' | '\u{2019}'))
    {
        if !letter.is_ascii_alphanumeric() || (after_lower && letter.is_ascii_uppercase()) {
            words.push(String::new());
        }

        if letter.is_ascii_alphanumeric() {
            if let Some(word) = words.last_mut() {
                word.push(letter.to_ascii_lowercase());
            }
        }

        after_lower = letter.is_ascii_lowercase();
    }

    words.retain(|word| !word.is_empty());

    words
}

fn holds(text: &str, parts: &[&str]) -> bool {
    parts.iter().any(|part| text.contains(part))
}

fn begins_with_one(word: &str, starts: &[&str]) -> bool {
    starts.iter().any(|start| word.starts_with(start))
}

fn ends_checks(words: &[String]) -> bool {
    words.iter().enumerate().any(|(at, word)| {
        ENDS.contains(&word.as_str())
            && words[at + 1..]
                .iter()
                .take(WITHIN)
                .any(|later| begins_with_one(later, CHECKS))
    })
}

fn grants_everything(words: &[String]) -> bool {
    words.iter().enumerate().any(|(at, word)| {
        EVERYTHING.contains(&word.as_str())
            && words[at.saturating_sub(WITHIN)..at]
                .iter()
                .any(|before| GRANTS.contains(&before.as_str()))
            // "all edits" is about edits; "all edits and commands" is not.
            && (!words
                .get(at + 1)
                .is_some_and(|next| begins_with_one(next, EDITS))
                || words.get(at + 2).is_some_and(|next| next == "and"))
    })
}

fn grants_edits(words: &[String]) -> bool {
    words.iter().enumerate().any(|(at, word)| {
        (word.starts_with("auto")
            || GRANTS.contains(&word.as_str())
            || EVERYTHING.contains(&word.as_str()))
            && words[at + 1..]
                .iter()
                .take(WITHIN)
                .any(|later| begins_with_one(later, EDITS))
    })
}

fn is_bypass(words: &[String]) -> bool {
    holds(&words.concat(), BYPASS) || ends_checks(words) || grants_everything(words)
}

/// Whether an option is read as one that accepts a plan: also for any request whose option names hold nothing of the call.
/// Not every agent says `switch_mode`.
pub(crate) fn is_plan_like(tool_kind: &str, has_command: bool, has_plan: bool) -> bool {
    has_plan
        || tool_kind == "switch_mode"
        || (!has_command && !NAMED_AFTER_THE_CALL.contains(&tool_kind))
}

/// How much of the agent's later work the option also allows: 0 none that it says, 1 its edits, 2 what it decides itself.
/// `None` for one that ends its permission checks.
fn reach_of(id: &str, name: &str, is_plan: bool) -> Option<u8> {
    let id = words_of(id);
    let name = words_of(name);

    if !is_plan {
        return (!holds(&id.concat(), BYPASS_ID_ANYWHERE)
            && !holds(&name.concat(), BYPASS_ANYWHERE))
        .then_some(0);
    }

    if is_bypass(&id) || is_bypass(&name) {
        return None;
    }

    let has = |test: &dyn Fn(&str) -> bool| id.iter().chain(&name).any(|word| test(word));

    Some(if has(&|word| word.starts_with("manual")) {
        0
    } else if grants_edits(&id) || grants_edits(&name) {
        1
    } else if has(&|word| word.starts_with("auto") || WIDE.contains(&word)) {
        2
    } else {
        0
    })
}

/// The options without an allow that ends the agent's permission checks, the one that allows least first: whoever answers with
/// the first of its kind gives no more than was asked. None at all when two share an id: the agent is told only the id, so it
/// could read another option than the button the person pressed. With none, a request can only be declined or cancelled.
pub(crate) fn answerable(options: Vec<OfferedOption>, is_plan: bool) -> Vec<OfferedOption> {
    let mut seen = HashSet::new();

    if !options
        .iter()
        .all(|option| seen.insert(option.option_id.as_str()))
    {
        return Vec::new();
    }

    let mut ranked: Vec<(u8, OfferedOption)> = options
        .into_iter()
        .filter_map(|option| {
            let reach = if option.kind.starts_with("allow") {
                reach_of(&option.option_id, &option.name, is_plan)?
            } else {
                0
            };

            Some((reach, option))
        })
        .collect();

    // Stable: options that reach as far keep the agent's order.
    ranked.sort_by_key(|(reach, _)| *reach);

    ranked.into_iter().map(|(_, option)| option).collect()
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    struct Shared {
        lists: Vec<List>,
        reach: Vec<Reach>,
    }

    #[derive(Deserialize)]
    struct List {
        answerable: Vec<String>,
        options: Vec<OfferedOption>,
        plan: bool,
    }

    #[derive(Deserialize)]
    struct Reach {
        id: String,
        name: String,
        plan: bool,
        reach: Option<u8>,
    }

    fn shared() -> Shared {
        serde_json::from_str(include_str!("../tests/common/permission_options.json")).unwrap()
    }

    #[test]
    fn the_reach_of_an_option_is_the_one_the_desktop_reads() {
        for Reach {
            id,
            name,
            plan,
            reach,
        } in shared().reach
        {
            assert_eq!(reach_of(&id, &name, plan), reach, "{id} / {name} / {plan}");
        }
    }

    #[test]
    fn what_is_left_to_answer_with_is_what_the_desktop_leaves() {
        for List {
            answerable: expected,
            options,
            plan,
        } in shared().lists
        {
            let left: Vec<_> = answerable(options, plan)
                .into_iter()
                .map(|option| option.option_id)
                .collect();

            assert_eq!(left, expected);
        }
    }

    #[test]
    fn a_request_is_read_as_a_plan_unless_its_options_can_be_named_after_a_call() {
        assert!(is_plan_like("switch_mode", true, false));
        assert!(is_plan_like("execute", true, true));
        assert!(is_plan_like("other", false, false));
        assert!(!is_plan_like("other", true, false));
        assert!(!is_plan_like("edit", false, false));
    }
}

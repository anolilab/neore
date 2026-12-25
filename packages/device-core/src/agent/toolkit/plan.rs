//! `plan`: the model's own checklist for a task, shown to the person as an ACP `plan` update.
//!
//! Nothing is kept here and nothing on the computer changes. Each call carries the whole list, as ACP's `plan` update does (a
//! client replaces its list with each one), and the reply is a short count the model can read back. This module only reads
//! and checks a call: [`Tool::plan_update`] hands the agent the typed entries, and the agent alone bounds, scrubs and sends
//! them (`acp/out.rs`), so there is one place that owns what leaves.
//!
//! [`Tool::plan_update`]: crate::agent::tools::Tool::plan_update

use std::sync::OnceLock;

use serde_json::{json, Value};

use crate::agent::tools::{PlanEntry, PlanPriority, PlanStatus, PLAN_MAX_CHARS, PLAN_MAX_ENTRIES};

/// The name, the description and the schema of `plan`, made from the limits the agent applies, so the words cannot drift.
pub(super) fn spec() -> (&'static str, &'static str, Value) {
    static TEXT: OnceLock<String> = OnceLock::new();

    let text = TEXT.get_or_init(|| {
        format!("Keeps your checklist for a task that takes several steps, and shows it to the person. Send the whole list every time (it replaces the last one): at most {PLAN_MAX_ENTRIES} entries, each with content (cut after {PLAN_MAX_CHARS} characters), status ({}) and optionally priority ({}). Mark an entry in_progress when you start it and completed when it is done. It changes nothing on the computer.", PlanStatus::NAMES.join(", "), PlanPriority::NAMES.join(", "))
    });

    (
        "plan",
        text.as_str(),
        json!({ "type": "object", "properties": {
            "entries": { "type": "array", "minItems": 1, "maxItems": PLAN_MAX_ENTRIES, "items": {
                "type": "object",
                "properties": {
                    "content": { "type": "string" },
                    "status": { "type": "string", "enum": PlanStatus::NAMES },
                    "priority": { "type": "string", "enum": PlanPriority::NAMES },
                },
                "required": ["content", "status"],
            } },
        }, "required": ["entries"] }),
    )
}

pub(super) fn title() -> String {
    "Update the plan".to_owned()
}

/// The entries of a call, or what is wrong with it, and how many are longer than the agent will show (it cuts them).
pub(super) fn entries(input: &Value) -> Result<(Vec<PlanEntry>, usize), String> {
    let list = input
        .get("entries")
        .and_then(Value::as_array)
        .ok_or("entries is required (a list of {content, status})")?;

    if list.is_empty() || list.len() > PLAN_MAX_ENTRIES {
        return Err(format!("entries holds 1 to {PLAN_MAX_ENTRIES} items"));
    }

    let mut long = 0;
    let mut out = Vec::with_capacity(list.len());

    for (index, entry) in list.iter().enumerate() {
        let at = |reason: &str| format!("entries[{index}]: {reason}");
        let text = |key: &str| entry.get(key).and_then(Value::as_str);
        let content = text("content")
            .map(str::trim)
            .filter(|content| !content.is_empty())
            .ok_or_else(|| at("content is required (a non-empty string)"))?;
        let status = text("status").and_then(PlanStatus::parse).ok_or_else(|| {
            at(&format!(
                "status is one of {}",
                PlanStatus::NAMES.join(", ")
            ))
        })?;
        let priority = match text("priority") {
            None => PlanPriority::Medium,
            Some(name) => PlanPriority::parse(name).ok_or_else(|| {
                at(&format!(
                    "priority is one of {}",
                    PlanPriority::NAMES.join(", ")
                ))
            })?,
        };

        long += usize::from(content.chars().count() > PLAN_MAX_CHARS);
        out.push(PlanEntry {
            content: content.to_owned(),
            priority,
            status,
        });
    }

    Ok((out, long))
}

/// What the model is told back: counts, not the list it just sent.
pub(super) fn summary(entries: &[PlanEntry], long: usize) -> String {
    let count = |status: PlanStatus| {
        entries
            .iter()
            .filter(|entry| entry.status == status)
            .count()
    };
    let mut out = format!(
        "plan updated: {} of {} done, {} in progress, {} pending",
        count(PlanStatus::Completed),
        entries.len(),
        count(PlanStatus::InProgress),
        count(PlanStatus::Pending)
    );

    if long > 0 {
        out.push_str(&format!(
            "; {long} entr{} cut to {PLAN_MAX_CHARS} characters",
            if long == 1 { "y" } else { "ies" }
        ));
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_is_read_with_a_default_priority_and_counted() {
        let input = json!({ "entries": [
            { "content": " read the code ", "status": "completed" },
            { "content": "write it", "status": "in_progress", "priority": "high" },
            { "content": "test it", "status": "pending", "priority": "low" },
        ] });
        let (list, long) = entries(&input).unwrap();

        assert_eq!(
            list[0],
            PlanEntry {
                content: "read the code".into(),
                priority: PlanPriority::Medium,
                status: PlanStatus::Completed
            }
        );
        assert_eq!(
            list.iter().map(|entry| entry.priority).collect::<Vec<_>>(),
            [PlanPriority::Medium, PlanPriority::High, PlanPriority::Low]
        );
        assert_eq!(
            summary(&list, long),
            "plan updated: 1 of 3 done, 1 in progress, 1 pending"
        );
    }

    #[test]
    fn what_is_not_a_list_of_entries_is_refused_with_the_reason() {
        let many: Vec<Value> = (0..=PLAN_MAX_ENTRIES)
            .map(|_| json!({ "content": "x", "status": "pending" }))
            .collect();

        for (bad, reason) in [
            (json!({}), "entries is required"),
            (json!({ "entries": [] }), "1 to 25"),
            (json!({ "entries": many }), "1 to 25"),
            (
                json!({ "entries": [{ "content": " ", "status": "pending" }] }),
                "entries[0]: content",
            ),
            (
                json!({ "entries": [{ "content": "x" }] }),
                "entries[0]: status is one of pending, in_progress, completed",
            ),
            (
                json!({ "entries": [{ "content": "x", "status": "done" }] }),
                "entries[0]: status",
            ),
            (
                json!({ "entries": [{ "content": "x", "status": "Pending" }] }),
                "entries[0]: status",
            ),
            (
                json!({ "entries": [{ "content": "x", "status": "pending", "priority": "urgent" }] }),
                "entries[0]: priority is one of high, medium, low",
            ),
        ] {
            let error = entries(&bad).unwrap_err();

            assert!(error.contains(reason), "{bad}: {error}");
        }
    }

    #[test]
    fn an_entry_longer_than_the_agent_shows_is_counted_in_characters_and_the_model_is_told() {
        let long = json!({ "entries": [
            { "content": "é".repeat(PLAN_MAX_CHARS + 1), "status": "pending" },
            { "content": "x".repeat(PLAN_MAX_CHARS), "status": "pending" },
        ] });
        let (list, long) = entries(&long).unwrap();

        assert_eq!(long, 1);
        assert!(summary(&list, long).ends_with("; 1 entry cut to 300 characters"));
    }

    #[test]
    fn the_names_round_trip_and_the_spec_is_made_from_them_and_the_limits() {
        for name in PlanStatus::NAMES {
            assert_eq!(
                serde_json::to_value(PlanStatus::parse(name).unwrap()).unwrap(),
                name
            );
        }

        for name in PlanPriority::NAMES {
            assert_eq!(
                serde_json::to_value(PlanPriority::parse(name).unwrap()).unwrap(),
                name
            );
        }

        let (name, description, schema) = spec();

        assert_eq!(name, "plan");
        assert!(
            description.contains("at most 25 entries") && description.contains("300 characters")
        );
        assert_eq!(
            schema["properties"]["entries"]["maxItems"],
            PLAN_MAX_ENTRIES
        );
        assert_eq!(
            schema["properties"]["entries"]["items"]["properties"]["status"]["enum"],
            json!(PlanStatus::NAMES)
        );
    }
}

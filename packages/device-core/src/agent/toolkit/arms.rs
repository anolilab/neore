//! The arms of the first-party agent: which eval features are on, read from the starter's variable.

/// Features of the agent that are off unless whoever starts it switches them on: each one is an arm of the eval, kept only
/// if the eval shows it pays. **Every switch is off in `Arms::default()`, and then the tool list is the five tools of
/// [`super`], exactly, and a result is what its tool made.**
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Arms {
    /// `apply_patch` (several files changed in one call, all or none), `search` and `find_files` (text and file names,
    /// bounded, `.gitignore`-aware), `outline` (the declarations of a file) and `plan` (the model's checklist, shown to the
    /// person as ACP `plan` updates). One arm: the eval judges them together.
    pub s4a: bool,
    /// `process` (a command started in the background, read in parts and stopped) and, in the agent's loop, the calls of one
    /// reply run together, with calls on one file one after the other (`agent/locks.rs`, `acp/together.rs`). One arm: the eval
    /// judges them together.
    pub s4b: bool,
    /// Notes on tool results after edits and commands ([`super::notes`]); adds no tool.
    pub s2: bool,
}

impl Arms {
    /// The agent's variable that names the arms, a comma list. The starter sets it (the eval adds it to the plan's
    /// environment, as it adds the model); the model and the folder cannot.
    pub const VARIABLE: &'static str = "NEORE_AGENT_ARMS";

    /// Whether the agent runs the calls of one reply together.
    pub fn parallel_calls(&self) -> bool {
        self.s4b
    }

    /// The arms a list names. An arm this build does not know is an error, so a misspelt name cannot leave an eval
    /// running the baseline under the feature's name.
    pub fn parse(list: Option<&str>) -> Result<Arms, String> {
        let mut arms = Arms::default();

        for name in list
            .unwrap_or("")
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            match name {
                "s4a" => arms.s4a = true,
                "s4b" => arms.s4b = true,
                "s2" => arms.s2 = true,
                other => return Err(format!("{}: no arm named {other}", Self::VARIABLE)),
            }
        }

        Ok(arms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_arm_list_is_read_strictly() {
        assert_eq!(Arms::parse(None), Ok(Arms::default()));
        assert_eq!(Arms::parse(Some("")), Ok(Arms::default()));
        assert_eq!(
            Arms::parse(Some(" s4a , ")),
            Ok(Arms {
                s4a: true,
                ..Arms::default()
            })
        );
        assert_eq!(
            Arms::parse(Some("s4b,s4a")),
            Ok(Arms {
                s4a: true,
                s4b: true,
                ..Arms::default()
            })
        );
        assert_eq!(
            Arms::parse(Some("s2,s4a")),
            Ok(Arms {
                s4a: true,
                s2: true,
                ..Arms::default()
            })
        );
        assert!(Arms::parse(Some("s4a,s9z")).unwrap_err().contains("s9z"));
    }
}

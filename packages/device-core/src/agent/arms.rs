//! The arms of the eval: features of the agent that are OFF unless whoever starts it names them in `NEORE_AGENT_ARMS`.
//! Each is kept only if the eval shows it pays. **With every switch off (`Arms::default()`) the agent is as it was:** the
//! tool list is the five tools of `toolkit`, a result is what its tool made, and the history is sent as it is stored (tests
//! pin all three).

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
    /// Notes on tool results after edits and commands (`toolkit/notes.rs`); adds no tool.
    pub s2: bool,
    /// Context that lasts a day: folding and compaction of a long conversation, prompt-cache markers, a cap on tool results
    /// kept whole in files, and a model's window and prices from the catalog, and handles that let a folded or summarised result be read
    /// back (`recall`, added when there is a folder for saved sessions). `equip` turns it into
    /// `Config::context_policy` and `Config::cache`, and the toolkit and the session read it too.
    pub s3a: bool,
    /// The loop guard: a turn that repeats the same failing step is warned and stopped (`Config::loop_guard`, `loop_guard.rs`).
    /// Adds no tool.
    pub s6: bool,
    /// The closing check: one short paragraph in the system prompt that asks the model, before it finishes, to re-read the task and
    /// check each rule and edge case it states, to prefer the conventional wording where the task is silent, and to run the
    /// project's own build or test command. Adds no tool; `equip` turns it into `Config::closing_check`. Judged on success, not on
    /// turns (`apps/desktop/src/acp/eval/arms.ts`).
    pub s7: bool,
    /// The project's instruction files read again: at the start of a turn the files `AGENTS.md` / `CLAUDE.md` found at open are
    /// stat'ed again, and when one changed (or one appeared or went) the context is rebuilt and the system prompt says in one
    /// line which files changed. Adds no tool; `equip` turns it into `Config::instruction_stamp` (`acp/refresh.rs`). Judged on
    /// success, not on turns (`apps/desktop/src/acp/eval/arms.ts`).
    pub s10: bool,
    /// Steering: a message sent while a turn runs reaches the model at the next safe point, after every call of the last reply has
    /// its result and before the next request (`neore/steer`, `acp/steer.rs`). Adds no tool; `equip` turns it into
    /// `Config::steering`. Judged on success, not on turns (`apps/desktop/src/acp/eval/arms.ts`).
    pub s11: bool,
    /// A formatter after an edit: once `write_file`, `edit_file` or `apply_patch` has written a file, the project's own `oxfmt` or
    /// `prettier` (a program file in its `node_modules/.bin`, each only where its config is; not Rust or Go) is run on that one file,
    /// in the same sandbox as `bash` with no network, and only if the person was shown the command (`toolkit/format.rs`). Adds no
    /// tool; nothing runs on Windows. Judged on success, not on turns (`apps/desktop/src/acp/eval/arms.ts`).
    pub s12: bool,
}

impl Arms {
    /// The agent's variable that names the arms, a comma list. The starter sets it (the eval adds it to the spawn plan's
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
                "s3a" => arms.s3a = true,
                "s6" => arms.s6 = true,
                "s7" => arms.s7 = true,
                "s10" => arms.s10 = true,
                "s11" => arms.s11 = true,
                "s12" => arms.s12 = true,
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
            Arms::parse(Some("s2,s3a,s4a,s4b,s6,s7,s10,s11,s12")),
            Ok(Arms {
                s2: true,
                s3a: true,
                s4a: true,
                s4b: true,
                s6: true,
                s7: true,
                s10: true,
                s11: true,
                s12: true
            })
        );
        assert!(Arms::parse(Some("s4a,s9z")).unwrap_err().contains("s9z"));
    }

    /// `tests/common/arms.json` is the list the desktop's eval pins `ARM_NAMES` to: each name in it is an arm here, and
    /// naming all of them turns on every switch, so an arm added to one side only fails a test on the other.
    #[test]
    fn the_arms_are_the_ones_the_shared_list_names() {
        let names: Vec<String> =
            serde_json::from_str(include_str!("../../tests/common/arms.json")).unwrap();
        let mut seen = Vec::new();

        for name in &names {
            let arms = Arms::parse(Some(name)).unwrap();

            assert_ne!(arms, Arms::default(), "{name} turns nothing on");
            assert!(
                !seen.contains(&arms),
                "{name} turns on the same arm as another name"
            );
            seen.push(arms);
        }

        // Exhaustive on purpose: a new switch makes this fail to compile until the list and the desktop's names have it.
        let Arms {
            s4a,
            s4b,
            s2,
            s3a,
            s6,
            s7,
            s10,
            s11,
            s12,
        } = Arms::parse(Some(&names.join(","))).unwrap();
        let switches = [s4a, s4b, s2, s3a, s6, s7, s10, s11, s12];

        assert!(switches.iter().all(|on| *on));
        assert_eq!(names.len(), switches.len(), "{names:?}");
    }

    /// The starter's names (`agent_policy`, ungated) are the agent's: a switch of the person's that names the steering arm turns on exactly that
    /// arm, through the variable the agent reads.
    #[test]
    fn the_starters_names_are_the_agents() {
        assert_eq!(Arms::VARIABLE, crate::agent_policy::ARMS_VARIABLE);
        assert_eq!(
            Arms::parse(Some(crate::agent_policy::STEERING_ARM)),
            Ok(Arms {
                s11: true,
                ..Arms::default()
            })
        );
    }

    #[test]
    fn only_the_s4b_arm_runs_the_calls_of_a_reply_together() {
        for arms in [
            Arms::default(),
            Arms {
                s2: true,
                s3a: true,
                s4a: true,
                ..Arms::default()
            },
        ] {
            assert!(!arms.parallel_calls());
        }

        assert!(Arms::parse(Some("s4b")).unwrap().parallel_calls());
    }
}

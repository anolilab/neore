//! Which of the built-in tools may run together in one reply, and which files each touches (`Tool::footprint`, `locks.rs`).
//!
//! The one table of the arm's parallel calls: a tool that is not in it runs alone, so a new tool is safe until it is added here
//! with a footprint that says what it touches.

use serde_json::Value;

use super::{patch, Kind, Toolkit};
use crate::agent::locks::{self, Footprint};
use crate::agent::tools::Ctx;
use crate::fs;

impl Toolkit {
    /// The files a call touches, by the name two spellings of a file share (`locks::key` of the path the confinement resolves,
    /// the one `write_file`, `edit_file` and `apply_patch` write to), for the calls of one reply that run together. A call whose
    /// path does not resolve is run alone when it writes and as a scan (after every earlier write) when it reads: it will refuse.
    pub(super) fn footprint(&self, kind: Kind, ctx: &Ctx, input: &Value) -> Footprint {
        match kind {
            // A command can touch anything, and a process is a command: every `process` call is in call order with all the
            // others, so a start and a read of its handle in one reply work. Judged before the folder is, so that a session
            // folder that no longer resolves cannot turn `[process stop, process read]` into two unordered calls.
            Kind::Bash | Kind::Process => return Footprint::Exclusive,
            // Two checklists in one reply are sent in the order written, so the last one the person sees is the model's last;
            // a plan touches nothing else.
            Kind::Plan => return Footprint::Plan,
            _ => {}
        }

        // A write a formatter follows runs a command after it, and a command can touch anything.
        if self.formats(kind, ctx, input) {
            return Footprint::Exclusive;
        }

        // A tool that is off, or a call outside the folder, touches nothing: it refuses.
        let (Ok(active), Ok(cwd)) = (self.active(), self.working(ctx)) else {
            return Footprint::Free;
        };
        let resolve = |raw: &str| {
            Self::absolute(&cwd, raw)
                .and_then(|absolute| fs::resolve_for_write(&absolute, &active.roots))
                .ok()
                .map(|path| locks::key(&path, fs::FOLDS_CASE))
        };
        let path = || input.get("path").and_then(Value::as_str).unwrap_or("");

        match kind {
            Kind::Bash | Kind::Process | Kind::Plan => unreachable!("answered above"),
            Kind::List | Kind::Search | Kind::Find => Footprint::Scan,
            // A path that does not resolve inside the approved folders is a file in the agent's scratch folder (which no call of
            // a reply writes) or a refusal: a scan, which waits for every earlier write, is safe for both.
            Kind::Read | Kind::Outline => resolve(path()).map_or(Footprint::Scan, Footprint::Read),
            Kind::Write | Kind::Edit => {
                resolve(path()).map_or(Footprint::Exclusive, |key| Footprint::write([key]))
            }
            Kind::Patch => patch::raw_paths(input)
                .and_then(|paths| {
                    paths
                        .into_iter()
                        .map(resolve)
                        .collect::<Option<Vec<String>>>()
                })
                .map_or(Footprint::Exclusive, Footprint::write),
        }
    }
}

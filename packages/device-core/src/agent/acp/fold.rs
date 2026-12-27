//! Folding and compaction of a long conversation (arm `s3a`; off unless the starter names it). Everything here is pure: it
//! reads a conversation and says what to change, and `compact.rs` does the changing.
//!
//! **Folding** replaces an old tool result by a short, deterministic note. The stored history is never touched: the
//! session keeps the position of each folded result and the note is put in place when a request is made, so what is sent
//! is the same bytes from one call to the next (a fold that moved with a sliding window would miss the provider's prompt
//! cache on every call). Folds grow in batches: nothing is folded until the request passes `fold_at` of the room the
//! model has, and a batch must give back at least `min_reclaim` of it.
//!
//! **Compaction** replaces the oldest messages by a summary (see `compact.rs`), keeping the last messages whole. It is
//! planned here, on the folded view, and committed only if the result still pairs every tool call with its result.
//!
//! "Room" below is the model's context window less what a reply may take (`max_tokens`): a request over it is refused by
//! a server that holds prompt and reply to the window together.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::super::toolkit::SHELL_RESULT_MAX;
use super::model::{estimate, tokens};
use super::{Block, Message, Role};

/// The numbers of the arm. They are this implementation's own, for the eval to tune; a test sets them small.
#[derive(Clone, Debug)]
pub struct ContextPolicy {
    /// Folding starts when a request is estimated at this share of the room.
    pub fold_at: f64,
    /// Compaction starts at this share, after folding.
    pub compact_at: f64,
    /// The last tool results are never folded (the model is still working with them).
    pub keep_recent: usize,
    /// A result at or under this many bytes is not worth a note.
    pub fold_floor: usize,
    /// A fold or a compaction that gives back less than this share of the room is not made.
    pub min_reclaim: f64,
    /// The share of the room that a compaction keeps whole at the end of the conversation.
    pub tail: f64,
    /// The most output tokens of the summary (less where the window is small).
    pub summary_tokens: u32,
    /// A tool result may carry this share of the model's window back (three bytes to a token, like every estimate here):
    /// more is kept as its head and tail with the whole text in a file.
    pub cap_share: f64,
    /// The cap never goes under this many bytes: the most a shell result is (it is cut once, by `bash`, at its own limit),
    /// so the two cuts never meet, and never over `cap_ceiling`.
    pub cap_floor: usize,
    pub cap_ceiling: usize,
}

impl Default for ContextPolicy {
    fn default() -> Self {
        ContextPolicy {
            fold_at: 0.60,
            compact_at: 0.80,
            keep_recent: 8,
            fold_floor: 300,
            min_reclaim: 0.05,
            tail: 0.25,
            summary_tokens: 16_384,
            cap_share: 0.10,
            cap_floor: SHELL_RESULT_MAX,
            cap_ceiling: 160_000,
        }
    }
}

impl ContextPolicy {
    /// The most bytes one tool result carries back for a model with a window of `window` tokens: `cap_share` of it, within
    /// the floor and the ceiling (38,400 bytes at the default 128,000).
    pub fn result_cap(&self, window: usize) -> usize {
        ((window as f64 * self.cap_share * 3.0) as usize)
            .max(self.cap_floor)
            .min(self.cap_ceiling)
    }
}

/// Where a tool result sits in the history: its message and its block. A tool call's id is the provider's or, for a server
/// that sends none, `call_<position in the reply>`, so ids repeat across a session and cannot name a result.
pub(super) type Spot = (usize, usize);

/// What a tool calls a call of it (see `model.rs#titler`).
pub(super) type Title<'a> = &'a dyn Fn(&str, &Value) -> String;

/// What a compaction left at the front of the history, kept apart from the messages so that the next compaction does not
/// have to tell a summary from something the person wrote.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Lead {
    pub(super) summary: String,
    /// Every prompt of the person that the compactions so far took out of the history, as they wrote it, oldest first. The
    /// first is the task; [`leading`] restates them within bounds.
    pub(super) prompts: Vec<String>,
}

/// What a session has folded, and when it last gave up.
#[derive(Default)]
pub(super) struct FoldState {
    /// The results shown as a note.
    pub(super) spots: HashSet<Spot>,
    /// The number of results in the history when a fold gave back too little: nothing is tried again until a new result
    /// is added (the same useless work would be done after every call).
    pub(super) stalled: Option<usize>,
    /// The length of the history when a compaction failed or gave back too little.
    pub(super) compact_stalled: Option<usize>,
    /// The length of the history at the latest fold or compaction (0: none). A reasoning block is bound to the
    /// conversation before it, so those of the messages before this point are no longer valid and are not sent; those
    /// after it were written with the edit in place.
    pub(super) edited_at: usize,
    /// The first message of the history when a compaction made it.
    pub(super) lead: Option<Lead>,
    /// The handle the record gave to a result, by where it sits (arm `s3a`, only for a result whose line the record holds):
    /// the note of a fold and the index of a summary name it, and the `recall` tool reads the original by it.
    pub(super) handles: HashMap<Spot, u32>,
    /// The highest handle given so far (0: none); the next result that gets one takes the number after.
    pub(super) last_handle: u32,
    /// The handles of the results of the reply that just ran, by the call they answer, until they are in the history.
    pub(super) pending: HashMap<String, u32>,
}

/// How a handle is written to the model: `T7`.
pub(super) fn label(handle: u32) -> String {
    format!("T{handle}")
}

/// Messages added since a failed compaction before another is tried.
pub(super) const RETRY_AFTER: usize = 8;

/// The most characters of a call's title or of a result's first line in a note.
const TITLE_CHARS: usize = 120;
const HEAD_CHARS: usize = 100;

fn clip(text: &str, chars: usize) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let flat = flat.trim();

    match flat.char_indices().nth(chars) {
        Some((cut, _)) => format!("{}…", &flat[..cut]),
        None => flat.to_owned(),
    }
}

/// Where the whole of a result is, when an earlier cut kept it in a file: such a result has a line that reads
/// `[the whole result (N bytes) is in PATH; read it with …]` (`bash` says `output`, and may add `, cut at 8 MiB`) after the
/// cut line (`[… N bytes left out …]`, in both tools). What a tool adds after that (notes on the result, a process's notes)
/// comes behind it, so the last such line counts, and a line that looks like it counts only after a cut line.
fn kept_whole(content: &str) -> Option<(usize, &str)> {
    let lines: Vec<&str> = content.lines().collect();
    let at = lines
        .iter()
        .rposition(|line| line.starts_with("[the whole "))?;

    if !lines[..at]
        .iter()
        .any(|line| line.starts_with("[… ") && line.contains(" left out"))
    {
        return None;
    }

    let line = lines[at].strip_prefix("[the whole ")?;
    let size = line
        .split_once(" (")?
        .1
        .split_once(" bytes")?
        .0
        .parse()
        .ok()?;
    let path = line
        .split_once(" is in ")?
        .1
        .split_once("; read it with")?
        .0;

    Some((size, path))
}

/// The note for a folded result. The same call and the same text always give the same note. A result that was cut and kept
/// whole in a file keeps its path and its whole size in the note, not the size of what was shown. `handle` is where the
/// original can be read again (`recall`); without one the note says the output is gone, since a command cannot always be run
/// again and a run again may not give the same.
pub(super) fn note(title: &str, content: &str, handle: Option<u32>) -> String {
    let head = content
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| format!(", it began \"{}\"", clip(line, HEAD_CHARS)))
        .unwrap_or_default();
    let title = clip(title, TITLE_CHARS);
    let again =
        handle.map(|handle| format!("Call recall with {} to read it again.", label(handle)));

    match kept_whole(content) {
        Some((size, path)) => format!(
            "[folded: {title} gave {size} bytes{head}, and the whole is in {path}. Read that file if you need it.{}]",
            again.map(|text| format!(" {text}")).unwrap_or_default()
        ),
        None => format!(
            "[folded: {title} gave {} bytes in {} lines{head}. {}]",
            content.len(),
            content.lines().count(),
            again.unwrap_or_else(|| "The output is gone; running it again may differ or repeat its effect.".to_owned())
        ),
    }
}

/// Whether a result tells of a failure: one the tool marked, or a command that ended with a non-zero exit code (`bash`
/// returns that as an ordinary result that starts `exit code N`).
pub(super) fn failed(content: &str, is_error: bool) -> bool {
    is_error
        || content
            .strip_prefix("exit code ")
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|code| code.parse::<i64>().ok())
            .is_some_and(|code| code != 0)
}

/// The call that a result in message `at` answers: the one of that id in the message before it.
fn call_before<'a>(history: &'a [Message], at: usize, id: &str) -> Option<(&'a str, &'a Value)> {
    history
        .get(at.checked_sub(1)?)?
        .blocks
        .iter()
        .find_map(|block| match block {
            Block::ToolUse {
                id: call,
                name,
                input,
            } if call == id => Some((name.as_str(), input)),
            _ => None,
        })
}

/// The conversation as it is sent: the stored one with each folded result shown as its note, and without the reasoning
/// blocks of the messages before `edited_at`. With nothing folded or edited it is the stored one.
pub(super) fn view(
    history: &[Message],
    (spots, handles): (&HashSet<Spot>, &HashMap<Spot, u32>),
    edited_at: usize,
    title: Title,
) -> Vec<Message> {
    let mut copy = history.to_vec();

    for message in copy.iter_mut().take(edited_at) {
        message.blocks.retain(|block| {
            !matches!(
                block,
                Block::Thinking { .. } | Block::RedactedThinking { .. }
            )
        });
    }

    for &(at, block) in spots {
        let Some(Block::ToolResult { id, content, .. }) = copy
            .get_mut(at)
            .and_then(|message| message.blocks.get_mut(block))
        else {
            continue;
        };

        if let Some((name, input)) = call_before(history, at, id) {
            *content = note(
                &title(name, input),
                content,
                handles.get(&(at, block)).copied(),
            );
        }
    }

    copy
}

/// Where the first message of the open turn sits after the first `cut` messages were replaced by one: still after the summary, or
/// inside it (then at the summary, which carries the turn's opening words). The one rule of a live compaction and of a record's
/// `Splice`.
pub(super) fn turn_start_after(turn_start: usize, cut: usize) -> usize {
    if turn_start >= cut {
        turn_start - cut + 1
    } else {
        0
    }
}

impl FoldState {
    /// The history is cut to its first `keep` messages: what the fold knew of the rest goes with them (the folded results and
    /// the stall marks, which count messages that are no longer there, and the summary when nothing is left to hold it).
    pub(super) fn forget_from(&mut self, keep: usize) {
        self.spots.retain(|&(at, _)| at < keep);
        self.handles.retain(|&(at, _), _| at < keep);
        self.edited_at = self.edited_at.min(keep);
        self.stalled = None;
        self.compact_stalled = None;

        if keep == 0 {
            self.lead = None;
        }
    }
}

/// Where the folded results sit after the first `cut` messages were replaced by one.
pub(super) fn after_cut(spots: &HashSet<Spot>, cut: usize) -> HashSet<Spot> {
    spots
        .iter()
        .filter(|&&(at, _)| at >= cut)
        .map(|&(at, block)| (at - cut + 1, block))
        .collect()
}

/// [`after_cut`] for the handles of the results.
pub(super) fn after_cut_handles(handles: &HashMap<Spot, u32>, cut: usize) -> HashMap<Spot, u32> {
    handles
        .iter()
        .filter(|&(&(at, _), _)| at >= cut)
        .map(|(&(at, block), &handle)| ((at - cut + 1, block), handle))
        .collect()
}

/// The request's size in tokens: the conversation as it is sent and what comes with every request.
pub(super) fn size(view: &[Message], overhead: usize) -> usize {
    estimate(view) + overhead
}

fn result_count(history: &[Message]) -> usize {
    history
        .iter()
        .flat_map(|message| &message.blocks)
        .filter(|block| matches!(block, Block::ToolResult { .. }))
        .count()
}

pub(super) enum Folding {
    /// Nothing to do yet.
    Wait,
    /// The results to fold now.
    Fold(Vec<Spot>),
    /// A batch was worked out and gave back too little: not made, and not tried again before a new result.
    Stalled(usize),
}

/// The next batch to fold.
pub(super) fn plan_fold(
    history: &[Message],
    state: &FoldState,
    policy: &ContextPolicy,
    room: usize,
    overhead: usize,
    title: Title,
) -> Folding {
    let results = result_count(history);

    if state.stalled == Some(results) {
        return Folding::Wait;
    }

    let shown = view(
        history,
        (&state.spots, &state.handles),
        state.edited_at,
        title,
    );

    if (size(&shown, overhead) as f64) < policy.fold_at * room as f64 {
        return Folding::Wait;
    }

    let mut seen = 0;
    let (mut spots, mut reclaim) = (Vec::new(), 0usize);

    for (at, message) in history.iter().enumerate() {
        for (index, block) in message.blocks.iter().enumerate() {
            let Block::ToolResult {
                id,
                content,
                is_error,
            } = block
            else {
                continue;
            };

            seen += 1;

            // The last results, failures (what went wrong is what the model needs to remember), notes already made and
            // results too small to be worth one stay as they are.
            if results - seen < policy.keep_recent
                || failed(content, *is_error)
                || state.spots.contains(&(at, index))
                || content.len() <= policy.fold_floor
            {
                continue;
            }

            let Some((name, input)) = call_before(history, at, id) else {
                continue;
            };
            let shorter = note(
                &title(name, input),
                content,
                state.handles.get(&(at, index)).copied(),
            )
            .len();

            if shorter >= content.len() {
                continue;
            }

            reclaim += tokens(content.len() - shorter);
            spots.push((at, index));
        }
    }

    if spots.is_empty() || (reclaim as f64) < policy.min_reclaim * room as f64 {
        return Folding::Stalled(results);
    }

    Folding::Fold(spots)
}

pub(super) enum Compaction {
    /// Not yet, or not now.
    Wait,
    /// Wanted, but there is nothing it could cut: not tried again before the history has grown.
    Stalled,
    /// Replace the messages before this one.
    Cut(usize),
}

/// Whether to compact now and where. `shown` is the conversation as it is sent, `calls` the model calls this prompt has
/// made and `step_cap` what it may make: the summary is a call of its own, and the call it makes room for must still fit.
pub(super) fn plan_compact(
    shown: &[Message],
    state: &FoldState,
    policy: &ContextPolicy,
    room: usize,
    overhead: usize,
    (calls, step_cap): (u32, u32),
) -> Compaction {
    let backing_off = state
        .compact_stalled
        .is_some_and(|length| shown.len() < length + RETRY_AFTER);

    if backing_off
        || (size(shown, overhead) as f64) < policy.compact_at * room as f64
        || calls + 2 > step_cap
    {
        return Compaction::Wait;
    }

    // An assistant message (so what stays starts with a whole call and its result and the cut never separates them),
    // with at least `tail` of the room after it.
    let keep = (policy.tail * room as f64) as usize;

    (1..shown.len().saturating_sub(1))
        .rev()
        .find(|&index| shown[index].role == Role::Assistant && estimate(&shown[index..]) >= keep)
        .filter(|&index| shown[index - 1].role == Role::User)
        .map_or(Compaction::Stalled, Compaction::Cut)
}

/// The text of each message the person wrote among `messages` (a message of tool results has none).
fn prompts_in(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .filter(|message| message.role == Role::User)
        .filter_map(|message| {
            let texts: Vec<&str> = message
                .blocks
                .iter()
                .filter_map(|block| match block {
                    Block::Text(text) => Some(text.as_str()),
                    _ => None,
                })
                .collect();

            (!texts.is_empty()).then(|| texts.join("\n"))
        })
        .collect()
}

/// What leads the history once the first `cut` messages are replaced by `summary`: every prompt of the person that was
/// among them joins those an earlier compaction kept, so the task and each rule they gave outlive the messages that
/// carried them.
pub(super) fn next_lead(
    summary: &str,
    history: &[Message],
    lead: Option<&Lead>,
    cut: usize,
) -> Lead {
    let skip = usize::from(lead.is_some());
    let mut prompts = lead.map(|lead| lead.prompts.clone()).unwrap_or_default();

    prompts.extend(prompts_in(&history[skip..cut]));

    Lead {
        summary: summary.to_owned(),
        prompts,
    }
}

/// The most characters of the opening prompt and of each prompt between the opening one and the last, and the most bytes
/// of those in the middle together. The last prompt is the request the work is on: it is never cut. A prompt over its
/// limit is cut at its end (`…[cut]`).
const OPENING_CHARS: usize = 8_000;
const PROMPT_CHARS: usize = 4_000;
const PROMPTS_BUDGET: usize = 16_000;

fn cut_text(text: &str, chars: usize) -> String {
    match text.char_indices().nth(chars) {
        Some((cut, _)) => format!("{}…[cut]", &text[..cut]),
        None => text.to_owned(),
    }
}

/// The prompts as they are restated, oldest first, and how many from the middle the budget left out (the newest of those
/// are kept first).
fn restated(prompts: &[String]) -> (Vec<String>, usize) {
    let [first, middle @ .., last] = prompts else {
        return (prompts.to_vec(), 0);
    };
    let mut kept: Vec<String> = Vec::new();
    let mut room = PROMPTS_BUDGET;

    for prompt in middle.iter().rev() {
        let text = cut_text(prompt, PROMPT_CHARS);

        if text.len() > room {
            break;
        }

        room -= text.len();
        kept.push(text);
    }

    let left_out = middle.len() - kept.len();

    kept.push(cut_text(first, OPENING_CHARS));
    kept.reverse();
    kept.push(last.clone());

    (kept, left_out)
}

/// The first message of a compacted history.
pub(super) fn leading(lead: &Lead) -> Message {
    let mut blocks = vec![Block::Text(format!(
        "[The earlier part of this conversation was summarised by you so the work could go on. The summary:]\n{}",
        lead.summary
    ))];
    let (shown, left_out) = restated(&lead.prompts);

    if !shown.is_empty() {
        blocks.push(Block::Text(format!(
            "[What the person asked, as they wrote it, oldest first{}:]",
            if left_out == 0 {
                String::new()
            } else {
                format!(" ({left_out} more in the middle are only in the summary)")
            }
        )));
        blocks.extend(shown.into_iter().map(Block::Text));
    }

    Message {
        role: Role::User,
        blocks,
    }
}

/// What heads the list of results a summary can still be read back from (see [`with_index`]).
const INDEX_HEADING: &str =
    "[Tool results taken out of this conversation; read one again with the recall tool:";
/// The most results the list names (the newest), and the most characters of one entry.
const INDEX_ENTRIES: usize = 60;
const ENTRY_CHARS: usize = 160;

/// A summary split into what the model wrote and the entries of the list that [`with_index`] put after it.
fn split_index(summary: &str) -> (&str, Vec<&str>) {
    let Some(at) = summary.rfind(&format!("\n\n{INDEX_HEADING}\n")) else {
        return (summary, Vec::new());
    };
    let rest = &summary[at + 2 + INDEX_HEADING.len() + 1..];
    let entries = rest
        .strip_suffix(']')
        .map(|list| list.lines().collect())
        .unwrap_or_default();

    (&summary[..at], entries)
}

/// The entries for the results among `messages` (the history from message `first` on) that have a handle: `T7 read_file a.rs
/// (4100 bytes)`, one line each.
pub(super) fn index_entries(
    history: &[Message],
    first: usize,
    cut: usize,
    handles: &HashMap<Spot, u32>,
    title: Title,
) -> Vec<String> {
    let mut entries = Vec::new();

    for at in first..cut.min(history.len()) {
        for (block, found) in history[at].blocks.iter().enumerate() {
            let (Block::ToolResult { id, content, .. }, Some(&handle)) =
                (found, handles.get(&(at, block)))
            else {
                continue;
            };
            let what = call_before(history, at, id)
                .map_or_else(|| "a call".to_owned(), |(name, input)| title(name, input));

            entries.push(clip(
                &format!("{} {what} ({} bytes)", label(handle), content.len()),
                ENTRY_CHARS,
            ));
        }
    }

    entries
}

/// `summary` with the list of the results taken out: those an earlier summary listed, then `entries`, the newest
/// [`INDEX_ENTRIES`] of them. The list is made here and not by the model, so it is the same whatever the model wrote.
pub(super) fn with_index(summary: &str, before: &str, entries: &[String]) -> String {
    let (_, earlier) = split_index(before);
    let mut all: Vec<String> = earlier.iter().map(|entry| (*entry).to_owned()).collect();

    all.extend(entries.iter().cloned());

    if all.len() > INDEX_ENTRIES {
        all.drain(..all.len() - INDEX_ENTRIES);
    }

    // A model that copied the earlier list into its own text is not listed twice.
    let (own, _) = split_index(summary);

    if all.is_empty() {
        return own.to_owned();
    }

    format!("{own}\n\n{INDEX_HEADING}\n{}]", all.join("\n"))
}

/// The earlier conversation as plain text for the summary: no tool blocks, each result cut to a share of `budget` bytes.
/// `head` is the stored messages after the leading one (the first of them is message `first` of the history); a summary
/// made before is told as such. A result that has a handle is tagged with it, so the summary can name it.
pub(super) fn transcript(
    lead: Option<&Lead>,
    head: &[Message],
    first: usize,
    handles: &HashMap<Spot, u32>,
    budget: usize,
    title: Title,
) -> String {
    let results = result_count(head).max(1);
    let each = (budget / results).clamp(200, 1_500);
    let mut out = String::new();

    if let Some(lead) = lead {
        out.push_str(&format!(
            "Earlier summary: {}\n",
            split_index(&lead.summary).0
        ));

        for text in &lead.prompts {
            out.push_str(&format!("Person (asked earlier): {}\n", clip(text, 1_000)));
        }
    }

    for (offset, message) in head.iter().enumerate() {
        let who = if message.role == Role::User {
            "Person"
        } else {
            "You"
        };

        for (block_at, block) in message.blocks.iter().enumerate() {
            match block {
                Block::Text(text) => out.push_str(&format!("{who}: {text}\n")),
                Block::ToolUse { name, input, .. } => out.push_str(&format!(
                    "You called {}\n",
                    clip(&title(name, input), TITLE_CHARS)
                )),
                Block::ToolResult {
                    content, is_error, ..
                } => out.push_str(&format!(
                    "Result{}{}: {}\n",
                    handles
                        .get(&(first + offset, block_at))
                        .map(|handle| format!(" [{}]", label(*handle)))
                        .unwrap_or_default(),
                    if failed(content, *is_error) {
                        " (an error)"
                    } else {
                        ""
                    },
                    clip(content, each)
                )),
                Block::Thinking { .. } | Block::RedactedThinking { .. } => {}
            }
        }
    }

    out
}

/// Why a conversation could not be sent as it is: a call without its result, a result without its call, or a first
/// message that is not the person's. Every compaction is checked with it before it replaces anything.
pub(super) fn pairs(messages: &[Message]) -> Result<(), String> {
    if messages
        .first()
        .is_some_and(|first| first.role != Role::User)
    {
        return Err("the conversation does not start with the person".into());
    }

    let mut open: Vec<&str> = Vec::new();

    for message in messages {
        let results: Vec<&str> = message
            .blocks
            .iter()
            .filter_map(|block| match block {
                Block::ToolResult { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();

        if message.role == Role::User {
            let mut want = open.clone();

            want.sort_unstable();

            let mut got = results.clone();

            got.sort_unstable();

            if want != got {
                return Err(format!("results {got:?} do not answer the calls {want:?}"));
            }

            open.clear();
        } else {
            if !open.is_empty() {
                return Err("an assistant message follows calls with no result".into());
            }

            open = message
                .blocks
                .iter()
                .filter_map(|block| match block {
                    Block::ToolUse { id, .. } => Some(id.as_str()),
                    _ => None,
                })
                .collect();
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::super::provider::long_conversation;
    use super::*;

    fn policy() -> ContextPolicy {
        ContextPolicy {
            keep_recent: 2,
            fold_floor: 20,
            ..ContextPolicy::default()
        }
    }

    /// The tool's name and its path, as a title.
    fn titled(name: &str, input: &Value) -> String {
        format!("{name} {}", input["path"].as_str().unwrap_or(""))
    }

    fn fold_of(history: &[Message], state: &FoldState, room: usize) -> Folding {
        plan_fold(history, state, &policy(), room, 0, &titled)
    }

    fn shown(history: &[Message], state: &FoldState) -> Vec<Message> {
        view(
            history,
            (&state.spots, &state.handles),
            state.edited_at,
            &titled,
        )
    }

    fn contents(conversation: &[Message]) -> Vec<String> {
        conversation
            .iter()
            .flat_map(|message| &message.blocks)
            .filter_map(|block| match block {
                Block::ToolResult { content, .. } => Some(content.clone()),
                _ => None,
            })
            .collect()
    }

    /// Replies that each call `read_file` with the id `call_0`, as a server that sends no ids makes them.
    fn repeated_ids(replies: usize) -> Vec<Message> {
        let mut messages = vec![Message {
            role: Role::User,
            blocks: vec![Block::Text("read them".into())],
        }];

        for index in 0..replies {
            messages.push(Message {
                role: Role::Assistant,
                blocks: vec![Block::ToolUse {
                    id: "call_0".into(),
                    name: "read_file".into(),
                    input: serde_json::json!({ "path": format!("f{index}") }),
                }],
            });
            messages.push(Message {
                role: Role::User,
                blocks: vec![Block::ToolResult {
                    id: "call_0".into(),
                    content: format!("{index}{}", "x".repeat(900)),
                    is_error: false,
                }],
            });
        }

        messages
    }

    #[test]
    fn a_note_is_the_same_every_time_and_says_what_it_replaced() {
        let first = note("Read src/main.rs", "fn main() {}\nsecond line\n", None);

        assert_eq!(
            first,
            note("Read src/main.rs", "fn main() {}\nsecond line\n", None)
        );
        assert_eq!(
            first,
            "[folded: Read src/main.rs gave 25 bytes in 2 lines, it began \"fn main() {}\". The output is gone; running it again may differ or repeat its effect.]"
        );
    }

    #[test]
    fn a_result_that_was_cut_keeps_its_file_and_its_whole_size_in_the_note() {
        let cut = "head of it\n[… 91000 bytes left out of the middle …]\ntail of it\n[the whole result (91234 bytes) is in /home/p/.neore/agent/tmp/agent-1-2-3/result-7.txt; read it with read_file and an offset and a limit]";
        let note = note("Read big.txt", cut, None);

        assert_eq!(
            note,
            "[folded: Read big.txt gave 91234 bytes, it began \"head of it\", and the whole is in /home/p/.neore/agent/tmp/agent-1-2-3/result-7.txt. Read that file if you need it.]"
        );
        // `bash` words its line its own way.
        let bash = "out\n[… 5 bytes of output left out …]\nend\n[the whole output (40000 bytes, cut at 8 MiB) is in /tmp/x/bash-2.txt; read it with read_file and an offset]";

        assert!(
            note_of(bash).contains("gave 40000 bytes")
                && note_of(bash).contains("/tmp/x/bash-2.txt")
        );
        // Text that only looks like it, with no cut line before it, is not a kept result.
        let lookalike = note_of("[the whole result (9 bytes) is in /a; read it with x]\nmore");

        assert!(lookalike.contains("in 2 lines") && !lookalike.contains("and the whole is in"));
    }

    #[test]
    fn a_kept_result_keeps_its_file_when_notes_follow_the_marker() {
        let cut = "head\n[… 91000 bytes left out of the middle …]\ntail\n[the whole result (91234 bytes) is in /home/p/.neore/agent/tmp/a/result-7.txt; read it with read_file and an offset and a limit]";
        let process_note = "[process 3 ended: exit code 0]";
        let notes = "\n[notes k7f2]\n- src/a.rs changed (2 lines)\n- a note: the whole thing";
        let plain = note_of(cut);

        assert!(plain.contains("gave 91234 bytes") && plain.contains("result-7.txt"));

        for after in [
            format!("{cut}\n{process_note}"),
            format!("{cut}\n\n{notes}"),
            format!("{cut}\n{process_note}\n{notes}"),
        ] {
            let note = note_of(&after);

            assert!(
                note.contains("gave 91234 bytes")
                    && note.contains("is in /home/p/.neore/agent/tmp/a/result-7.txt."),
                "{note}"
            );
            assert!(!note.contains("lines"), "{note}");
        }

        // A marker with no cut line before it is text, notes or not.
        let bare =
            note_of("[the whole result (9 bytes) is in /a; read it with x]\n[notes k7f2]\n- x");

        assert!(bare.contains("in 3 lines") && !bare.contains("and the whole is in"));
    }

    fn note_of(content: &str) -> String {
        note("t", content, None)
    }

    #[test]
    fn nothing_is_folded_below_the_threshold() {
        let history = long_conversation(10, &"x".repeat(900));
        let used = size(&history, 0);
        let state = FoldState::default();

        // The room is twice what the conversation needs: 50% full, under 60%.
        assert!(matches!(fold_of(&history, &state, used * 2), Folding::Wait));

        // One token either side of the point where 60% is reached.
        let at = (used as f64 / 0.60).floor() as usize;

        assert!(matches!(fold_of(&history, &state, at + 1), Folding::Wait));
        assert!(matches!(
            fold_of(&history, &state, at - 1),
            Folding::Fold(_)
        ));
    }

    #[test]
    fn the_last_results_failures_and_failed_commands_are_never_folded() {
        let mut history = long_conversation(10, &"x".repeat(900));

        // call3 is a command that failed but came back as a result like any other.
        if let Block::ToolResult { content, .. } = &mut history[8].blocks[0] {
            *content = format!("exit code 101\n{}", "x".repeat(900));
        }

        let Folding::Fold(spots) = fold_of(&history, &FoldState::default(), size(&history, 0))
        else {
            panic!("a full room folds");
        };
        let messages: Vec<usize> = spots.iter().map(|&(at, _)| at).collect();

        // The results sit in the even messages from 2; call1 (message 4) is an error, call3 (8) a failed command, and
        // call8 and call9 (18 and 20) the last two.
        for kept in [4, 8, 18, 20] {
            assert!(!messages.contains(&kept), "message {kept} was folded");
        }

        assert_eq!(spots.len(), 10 - 4);
        assert!(failed("exit code 101\nfoo", false));
        assert!(!failed("exit code 0\nfoo", false) && !failed("exit codes are fun", false));
        assert!(failed("plain", true));
    }

    #[test]
    fn a_fold_keeps_every_call_paired_with_its_result_and_is_stable() {
        let history = long_conversation(10, &"x".repeat(900));
        let Folding::Fold(spots) = fold_of(&history, &FoldState::default(), size(&history, 0))
        else {
            panic!("a full room folds");
        };
        // With the handles a record gives, as a note is made when there is somewhere to read the original from.
        let handles = spots.iter().copied().zip(1..).collect();
        let state = FoldState {
            spots: spots.into_iter().collect(),
            handles,
            ..FoldState::default()
        };
        let sent = shown(&history, &state);

        assert_eq!(pairs(&sent), Ok(()));
        assert_eq!(sent, shown(&history, &state), "the same view every time");
        assert!(size(&sent, 0) < size(&history, 0) / 2);
        assert_eq!(sent.len(), history.len());

        // The error keeps its text and its flag; a folded result says what it was.
        assert!(matches!(
            &sent[4].blocks[0],
            Block::ToolResult { content, is_error: true, .. } if content == &"x".repeat(900)
        ));
        assert!(contents(&sent)[0].starts_with("[folded: read_file src/f0.rs gave 900 bytes"));
    }

    #[test]
    fn results_whose_calls_share_an_id_are_folded_one_by_one() {
        let mut history = repeated_ids(8);
        let mut state = FoldState::default();
        let Folding::Fold(spots) = fold_of(&history, &state, size(&history, 0)) else {
            panic!("a full room folds");
        };

        // Six of the eight: the last two stay whatever their id says.
        assert_eq!(spots.len(), 6);

        state.spots = spots.into_iter().collect();

        let sent = contents(&shown(&history, &state));

        for (index, text) in sent.iter().enumerate().take(6) {
            assert!(
                text.starts_with(&format!("[folded: read_file f{index} gave")),
                "each note names its own call: {text}"
            );
        }

        assert!(sent[6].starts_with('6') && sent[7].starts_with('7'));

        // A new reply with the same id is not folded by the notes already made, and they do not change.
        history.extend(repeated_ids(1).into_iter().skip(1));

        let later = contents(&shown(&history, &state));

        assert_eq!(&later[..6], &sent[..6]);
        assert!(
            later[8].starts_with('0'),
            "the newest result is shown whole"
        );
    }

    #[test]
    fn reasoning_blocks_are_left_out_only_before_the_latest_edit() {
        let mut history = long_conversation(3, "r");
        let thinking = |text: &str| Block::Thinking {
            text: text.into(),
            signature: "s".into(),
        };
        let reasoning = |messages: &[Message]| -> Vec<usize> {
            messages
                .iter()
                .enumerate()
                .filter(|(_, message)| {
                    message
                        .blocks
                        .iter()
                        .any(|block| matches!(block, Block::Thinking { .. }))
                })
                .map(|(at, _)| at)
                .collect()
        };

        history[5].blocks.insert(0, thinking("after the edit"));

        assert_eq!(
            view(&history, (&HashSet::new(), &HashMap::new()), 0, &titled),
            history
        );
        assert_eq!(reasoning(&history), vec![1, 5]);

        let sent = view(&history, (&HashSet::new(), &HashMap::new()), 4, &titled);

        // Message 1 was written before the edit and is bound to what the edit changed; message 5 was written after it.
        assert_eq!(reasoning(&sent), vec![5]);
        assert_eq!(pairs(&sent), Ok(()));
    }

    #[test]
    fn a_batch_that_gives_back_too_little_waits_for_a_new_result() {
        let history = long_conversation(10, &"x".repeat(900));
        let used = size(&history, 0);
        // A room so large that the threshold is met only because of the overhead, and the batch is under 5% of it.
        let room = used * 20;
        let overhead = (0.6 * room as f64) as usize;
        let Folding::Stalled(results) = plan_fold(
            &history,
            &FoldState::default(),
            &policy(),
            room,
            overhead,
            &titled,
        ) else {
            panic!("too little to give back");
        };
        let state = FoldState {
            stalled: Some(results),
            ..FoldState::default()
        };
        let again =
            |history: &[Message]| plan_fold(history, &state, &policy(), room, overhead, &titled);

        assert!(matches!(again(&history), Folding::Wait));

        let mut longer = history.clone();

        longer.extend(long_conversation(1, &"y".repeat(900)).into_iter().skip(1));

        assert!(!matches!(again(&longer), Folding::Wait));
    }

    fn compaction(history: &[Message], state: &FoldState, room: usize, calls: u32) -> Compaction {
        plan_compact(history, state, &policy(), room, 0, (calls, 50))
    }

    #[test]
    fn compaction_starts_at_eighty_percent_of_the_room() {
        let history = long_conversation(10, &"x".repeat(900));
        let at = (size(&history, 0) as f64 / 0.80).floor() as usize;
        let state = FoldState::default();

        assert!(matches!(
            compaction(&history, &state, at + 1, 0),
            Compaction::Wait
        ));
        assert!(matches!(
            compaction(&history, &state, at - 1, 0),
            Compaction::Cut(_)
        ));
    }

    #[test]
    fn a_failed_compaction_is_not_tried_again_before_eight_more_messages() {
        let history = long_conversation(10, &"x".repeat(900));
        let room = size(&history, 0);
        let stalled = |length: usize| FoldState {
            compact_stalled: Some(length),
            ..FoldState::default()
        };

        assert!(matches!(
            compaction(
                &history,
                &stalled(history.len() - (RETRY_AFTER - 1)),
                room,
                0
            ),
            Compaction::Wait
        ));
        assert!(matches!(
            compaction(&history, &stalled(history.len() - RETRY_AFTER), room, 0),
            Compaction::Cut(_)
        ));
    }

    #[test]
    fn compaction_leaves_the_call_it_makes_room_for_under_the_cap() {
        let history = long_conversation(10, &"x".repeat(900));
        let room = size(&history, 0);
        let state = FoldState::default();

        // The summary takes one call and the next real call another.
        assert!(matches!(
            compaction(&history, &state, room, 48),
            Compaction::Cut(_)
        ));
        assert!(matches!(
            compaction(&history, &state, room, 49),
            Compaction::Wait
        ));
    }

    #[test]
    fn a_cut_leaves_a_whole_call_and_result_pair_first_and_something_to_cut() {
        let history = long_conversation(10, &"x".repeat(900));
        let room = size(&history, 0);
        let Compaction::Cut(cut) = compaction(&history, &FoldState::default(), room, 0) else {
            panic!("a cut");
        };

        assert_eq!(history[cut].role, Role::Assistant);
        assert_eq!(history[cut - 1].role, Role::User);
        assert!(estimate(&history[cut..]) >= (0.25 * room as f64) as usize);

        // What stays pairs by itself, with the leading message in front of it.
        let mut next = vec![leading(&next_lead("so far", &history, None, cut))];

        next.extend(history[cut..].iter().cloned());

        assert_eq!(pairs(&next), Ok(()));

        // A conversation too short to cut, however full the room: nothing to try again until it grows.
        assert!(matches!(
            compaction(&history[..2], &FoldState::default(), 1, 0),
            Compaction::Stalled
        ));
    }

    fn pair(id: &str) -> [Message; 2] {
        [
            Message {
                role: Role::Assistant,
                blocks: vec![Block::ToolUse {
                    id: id.into(),
                    name: "read_file".into(),
                    input: serde_json::json!({ "path": "x" }),
                }],
            },
            Message {
                role: Role::User,
                blocks: vec![Block::ToolResult {
                    id: id.into(),
                    content: "z".repeat(900),
                    is_error: false,
                }],
            },
        ]
    }

    fn text_blocks(message: &Message) -> Vec<&str> {
        message
            .blocks
            .iter()
            .filter_map(|block| match block {
                Block::Text(text) => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    fn asked(history: &mut Vec<Message>, text: &str) {
        history.push(Message {
            role: Role::User,
            blocks: vec![Block::Text(text.into())],
        });
    }

    #[test]
    fn every_prompt_the_cut_removes_is_restated_the_opening_one_first_and_the_last_whole() {
        let mut history = vec![];

        for (index, text) in ["the task", "rule one", "rule two"].into_iter().enumerate() {
            asked(&mut history, text);
            history.extend(pair(&format!("a{index}")));
        }

        asked(&mut history, "now do the docs");
        history.extend(pair("late"));

        // The cut is after "now do the docs": all four are among the messages replaced.
        let lead = next_lead("so far", &history, None, 10);

        assert_eq!(
            lead.prompts,
            ["the task", "rule one", "rule two", "now do the docs"]
        );

        let shown = leading(&lead);
        let texts = text_blocks(&shown);

        assert!(texts[0].contains("so far"));
        assert_eq!(
            &texts[2..],
            ["the task", "rule one", "rule two", "now do the docs"]
        );
        assert_eq!(shown.role, Role::User);

        // A cut before the last prompt leaves that one in the history, so it is not restated.
        assert_eq!(next_lead("s", &history, None, 9).prompts.len(), 3);
    }

    #[test]
    fn a_steer_joined_to_the_results_of_a_reply_is_restated_as_a_prompt_by_a_cut() {
        let mut history = vec![];

        asked(&mut history, "the task");
        history.extend(pair("a"));
        // The steer rides in the message of results, after them.
        history[2]
            .blocks
            .push(Block::Text("go left instead".into()));
        history.extend(pair("b"));

        let lead = next_lead("so far", &history, None, 4);

        assert_eq!(lead.prompts, ["the task", "go left instead"]);
        // Joined text moves no result: a result is still addressed by its message and block.
        assert!(matches!(history[2].blocks[0], Block::ToolResult { .. }));
        assert!(pairs(&history).is_ok());
    }

    #[test]
    fn restated_prompts_are_bounded_but_the_last_one_is_never_cut() {
        let mut prompts = vec!["T".repeat(20_000)];

        prompts.extend((0..20).map(|n| format!("{n:02}{}", "p".repeat(3_000))));
        // Instructions at the very end of a long request must reach the model.
        prompts.push(format!(
            "{} AND FINALLY: do not touch tests/",
            "q".repeat(10_000)
        ));

        let lead = Lead {
            summary: "s".into(),
            prompts: prompts.clone(),
        };
        let shown = leading(&lead);
        let texts = text_blocks(&shown);
        let body = &texts[2..];

        // The opening prompt is first and cut to its own limit; the last is whole.
        assert!(body[0].starts_with("TTT") && body[0].ends_with("…[cut]"));
        assert!(body[0].chars().count() <= OPENING_CHARS + "…[cut]".len());
        assert_eq!(body.last().unwrap(), prompts.last().unwrap());
        assert!(body.last().unwrap().ends_with("do not touch tests/"));

        // The middle ones fit the budget, the newest kept, and the header says how many are only in the summary.
        let middle: usize = body[1..body.len() - 1].iter().map(|text| text.len()).sum();

        assert!(middle <= PROMPTS_BUDGET, "{middle}");
        assert!(
            body[body.len() - 2].starts_with("19"),
            "the newest of them is kept"
        );
        assert!(texts[1].contains("more in the middle are only in the summary"));

        // A middle prompt over its own limit is cut at its end.
        let long = Lead {
            summary: "s".into(),
            prompts: vec!["a".into(), "b".repeat(9_000), "c".into()],
        };
        let shown = leading(&long);

        assert!(text_blocks(&shown)[3].ends_with("…[cut]") && text_blocks(&shown)[3].len() < 4_100);
        // The only prompt is both the opening one and the last: whole.
        let only = Lead {
            summary: "s".into(),
            prompts: vec!["x".repeat(30_000)],
        };

        assert_eq!(text_blocks(&leading(&only))[2].len(), 30_000);
    }

    #[test]
    fn two_compactions_under_one_request_leave_one_summary_and_every_request_once() {
        let mut history = vec![];

        asked(&mut history, "do X");

        for index in 0..8 {
            history.extend(pair(&format!("a{index}")));
        }

        let first = next_lead("S1", &history, None, 9);
        let mut next = vec![leading(&first)];

        next.extend(history[9..].iter().cloned());
        asked(&mut next, "then Y");

        for index in 0..4 {
            next.extend(pair(&format!("b{index}")));
        }

        // The first message is the lead, not something the person wrote: the second cut takes "then Y" and not the lead.
        let second = next_lead("S2", &next, Some(&first), 11);

        assert_eq!(second.prompts, ["do X", "then Y"]);

        let text = format!("{:?}", leading(&second));

        assert_eq!(text.matches("S2").count(), 1);
        assert!(!text.contains("S1"));
        assert_eq!(text.matches("do X").count(), 1);
        assert_eq!(text.matches("then Y").count(), 1);
        assert_eq!(text.matches("summarised by you").count(), 1);

        // The earlier summary reaches the new one as a summary, never as the person's words.
        let told = transcript(
            Some(&first),
            &next[1..9],
            1,
            &HashMap::new(),
            10_000,
            &titled,
        );

        assert!(told.starts_with("Earlier summary: S1\n"));
        assert!(told.contains("Person (asked earlier): do X\n"));
        assert!(!told.contains("Person: S1") && !told.contains("Person: [The earlier"));
    }

    #[test]
    fn the_transcript_names_each_call_by_its_title_and_marks_a_failed_command() {
        let mut history = long_conversation(3, "fine");

        if let Block::ToolResult { content, .. } = &mut history[6].blocks[0] {
            *content = "exit code 2\nboom".into();
        }

        let told = transcript(None, &history, 0, &HashMap::new(), 10_000, &titled);

        assert!(told.contains("You called read_file src/f0.rs\n"));
        assert!(told.contains("Result (an error): exit code 2 boom\n"));
        assert!(told.contains("Result: fine\n"));
    }

    #[test]
    fn folded_positions_follow_a_compaction() {
        let spots: HashSet<Spot> = [(2, 0), (6, 0), (9, 0)].into_iter().collect();

        // The first six messages became one: message 6 is now message 1, message 9 message 4, and message 2 is gone.
        assert_eq!(after_cut(&spots, 6), [(1, 0), (4, 0)].into_iter().collect());
    }

    #[test]
    fn a_conversation_with_an_unanswered_or_orphan_call_does_not_pair() {
        let mut history = long_conversation(3, "r");

        assert_eq!(pairs(&history), Ok(()));

        // A result removed.
        let removed = history.remove(4);

        assert!(pairs(&history).is_err());
        history.insert(4, removed);

        // The call removed, leaving its result.
        history[3]
            .blocks
            .retain(|block| !matches!(block, Block::ToolUse { .. }));

        assert!(pairs(&history).is_err());
    }

    #[test]
    fn what_a_fold_knew_of_messages_that_left_the_history_goes_with_them() {
        let mut state = FoldState {
            spots: HashSet::from([(1, 0), (4, 0), (6, 1)]),
            stalled: Some(3),
            compact_stalled: Some(9),
            edited_at: 8,
            lead: Some(Lead::default()),
            handles: HashMap::from([((1, 0), 1), ((4, 0), 2), ((6, 1), 3)]),
            ..FoldState::default()
        };

        state.forget_from(5);

        assert_eq!(state.spots, HashSet::from([(1, 0), (4, 0)]));
        assert_eq!(state.handles, HashMap::from([((1, 0), 1), ((4, 0), 2)]));
        assert_eq!(state.edited_at, 5);
        assert_eq!((state.stalled, state.compact_stalled), (None, None));
        // The summary still heads what is left.
        assert!(state.lead.is_some());

        // Nothing left: no summary either, or the next compaction would skip a message that is not there.
        state.forget_from(0);

        assert!(state.spots.is_empty() && state.lead.is_none());
        assert_eq!(state.edited_at, 0);
    }

    #[test]
    fn a_note_with_a_handle_says_where_to_read_the_original_and_never_to_run_it_again() {
        let plain = note("Read a.rs", "fn a() {}\nmore\n", Some(7));

        assert_eq!(
            plain,
            "[folded: Read a.rs gave 15 bytes in 2 lines, it began \"fn a() {}\". Call recall with T7 to read it again.]"
        );

        let cut = "head\n[… 91000 bytes left out of the middle …]\ntail\n[the whole result (91234 bytes) is in /tmp/r-7.txt; read it with read_file and an offset and a limit]";
        let kept = note("Read big.txt", cut, Some(8));

        assert!(kept.ends_with("is in /tmp/r-7.txt. Read that file if you need it. Call recall with T8 to read it again.]"), "{kept}");

        // With none, a command that cannot be repeated is not told to repeat it.
        for text in [note("t", "x\ny", None), note("t", cut, None)] {
            assert!(
                !text.contains("Run the tool again") && !text.contains("run the tool again"),
                "{text}"
            );
        }

        assert!(note("t", "x\ny", None)
            .contains("The output is gone; running it again may differ or repeat its effect."));
    }

    #[test]
    fn a_folded_view_shows_each_results_own_handle() {
        let history = long_conversation(10, &"x".repeat(900));
        let Folding::Fold(spots) = fold_of(&history, &FoldState::default(), size(&history, 0))
        else {
            panic!("a full room folds");
        };
        // Handles by the order of the results, as the record gives them.
        let mut state = FoldState {
            spots: spots.iter().copied().collect(),
            ..FoldState::default()
        };

        for (n, spot) in spots.iter().enumerate() {
            state.handles.insert(*spot, 100 + n as u32);
        }

        let sent = shown(&history, &state);
        let notes: Vec<String> = contents(&sent)
            .into_iter()
            .filter(|text| text.starts_with("[folded"))
            .collect();

        assert_eq!(notes.len(), spots.len());

        for (n, spot) in spots.iter().enumerate() {
            let Block::ToolResult { content, .. } = &sent[spot.0].blocks[spot.1] else {
                panic!("a result");
            };

            assert!(
                content.contains(&format!("Call recall with T{} ", 100 + n as u32)),
                "{content}"
            );
        }
    }

    #[test]
    fn the_list_after_a_summary_is_made_here_bounded_and_carried_into_the_next_summary() {
        let history = long_conversation(4, &"x".repeat(900));
        let handles: HashMap<Spot, u32> = [((2, 0), 1), ((4, 0), 2)].into_iter().collect();
        let entries = index_entries(&history, 0, 5, &handles, &titled);

        assert_eq!(entries.len(), 2);
        assert!(
            entries[0].starts_with("T1 read_file ") && entries[0].ends_with("(900 bytes)"),
            "{entries:?}"
        );

        let first = with_index("the model's own words", "", &entries);

        assert!(first.starts_with("the model's own words\n\n[Tool results taken out"));
        assert!(first.ends_with("(900 bytes)]"));

        // The next summary keeps the earlier entries and adds its own; a model that copied the list is not listed twice.
        let more = vec!["T3 read_file z (10 bytes)".to_owned()];
        let second = with_index(
            &format!("new words\n\n{}", &first[first.find("[Tool").unwrap()..]),
            &first,
            &more,
        );

        assert_eq!(second.matches("[Tool results taken out").count(), 1);
        assert_eq!(
            second.lines().filter(|line| line.starts_with('T')).count(),
            3,
            "{second}"
        );
        assert!(second.starts_with("new words\n\n"));

        // At most sixty entries, the newest.
        let many: Vec<String> = (0..80).map(|n| format!("T{n} x")).collect();
        let capped = with_index("s", "", &many);

        assert_eq!(
            capped.lines().filter(|line| line.starts_with('T')).count(),
            INDEX_ENTRIES
        );
        assert!(capped.contains("T79 x") && !capped.contains("T19 x"));

        // With nothing to list the summary is the model's words alone, and the earlier summary the model is shown has no list.
        assert_eq!(with_index("s", "", &[]), "s");

        let lead = Lead {
            summary: first,
            prompts: Vec::new(),
        };
        let told = transcript(Some(&lead), &[], 0, &HashMap::new(), 1_000, &titled);

        assert!(
            told.contains("Earlier summary: the model's own words\n")
                && !told.contains("Tool results taken out"),
            "{told}"
        );
    }

    #[test]
    fn the_text_a_summary_is_made_from_tags_the_results_that_have_handles() {
        let history = long_conversation(3, &"x".repeat(300));
        let handles: HashMap<Spot, u32> = [((2, 0), 5)].into_iter().collect();
        let told = transcript(None, &history, 0, &handles, 100_000, &titled);

        assert_eq!(told.matches("Result [T5]: ").count(), 1, "{told}");
        assert!(told.contains("Result: "));
    }

    #[test]
    fn handles_move_with_their_results_when_the_front_of_the_history_is_replaced() {
        let handles: HashMap<Spot, u32> = [((1, 0), 1), ((4, 0), 2), ((6, 1), 3)]
            .into_iter()
            .collect();

        assert_eq!(
            after_cut_handles(&handles, 6),
            [((1, 1), 3)].into_iter().collect()
        );
        assert_eq!(
            after_cut_handles(&handles, 3),
            [((2, 0), 2), ((4, 1), 3)].into_iter().collect()
        );
    }
}

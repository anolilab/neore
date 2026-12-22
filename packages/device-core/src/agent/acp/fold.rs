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

use std::collections::HashSet;

use serde_json::Value;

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
        }
    }
}

/// Where a tool result sits in the history: its message and its block. A tool call's id is the provider's or, for a server
/// that sends none, `call_<position in the reply>`, so ids repeat across a session and cannot name a result.
pub(super) type Spot = (usize, usize);

/// What a tool calls a call of it (see `model.rs#titler`).
pub(super) type Title<'a> = &'a dyn Fn(&str, &Value) -> String;

/// What a compaction left at the front of the history, kept apart from the messages so that the next compaction does not
/// have to tell a summary from something the person wrote.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Lead {
    pub(super) summary: String,
    /// What the person last asked, as they wrote it, when the compaction removed it from the history (else empty).
    pub(super) prompt: Vec<Block>,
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

/// The note for a folded result. The same call and the same text always give the same note.
pub(super) fn note(title: &str, content: &str) -> String {
    let head = content.lines().find(|line| !line.trim().is_empty());

    format!(
        "[folded: {} gave {} bytes in {} lines{}. Run the tool again if you need it.]",
        clip(title, TITLE_CHARS),
        content.len(),
        content.lines().count(),
        head.map(|line| format!(", it began \"{}\"", clip(line, HEAD_CHARS)))
            .unwrap_or_default(),
    )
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
    spots: &HashSet<Spot>,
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
            *content = note(&title(name, input), content);
        }
    }

    copy
}

/// Where the folded results sit after the first `cut` messages were replaced by one.
pub(super) fn after_cut(spots: &HashSet<Spot>, cut: usize) -> HashSet<Spot> {
    spots
        .iter()
        .filter(|&&(at, _)| at >= cut)
        .map(|&(at, block)| (at - cut + 1, block))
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

    let shown = view(history, &state.spots, state.edited_at, title);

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
            let shorter = note(&title(name, input), content).len();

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

/// The last message the person wrote after the first `skip` (one with text; a message of tool results has none).
pub(super) fn latest_prompt(history: &[Message], skip: usize) -> Option<usize> {
    history
        .iter()
        .enumerate()
        .skip(skip)
        .rev()
        .find(|(_, message)| {
            message.role == Role::User
                && message
                    .blocks
                    .iter()
                    .any(|block| matches!(block, Block::Text(_)))
        })
        .map(|(index, _)| index)
}

/// What leads the history once the first `cut` messages are replaced by `summary`: the person's latest request is kept
/// whole when it is among them, and what an earlier compaction kept stays only while no later request has replaced it.
pub(super) fn next_lead(
    summary: &str,
    history: &[Message],
    lead: Option<&Lead>,
    cut: usize,
) -> Lead {
    let prompt = match latest_prompt(history, usize::from(lead.is_some())) {
        Some(at) if at < cut => history[at].blocks.clone(),
        Some(_) => Vec::new(),
        None => lead.map(|lead| lead.prompt.clone()).unwrap_or_default(),
    };

    Lead {
        summary: summary.to_owned(),
        prompt,
    }
}

/// The first message of a compacted history.
pub(super) fn leading(lead: &Lead) -> Message {
    let mut blocks = vec![Block::Text(format!(
        "[The earlier part of this conversation was summarised by you so the work could go on. The summary:]\n{}",
        lead.summary
    ))];

    if !lead.prompt.is_empty() {
        blocks.push(Block::Text(
            "[The person's latest request, as they wrote it:]".into(),
        ));
        blocks.extend(lead.prompt.iter().cloned());
    }

    Message {
        role: Role::User,
        blocks,
    }
}

/// The earlier conversation as plain text for the summary: no tool blocks, each result cut to a share of `budget` bytes.
/// `head` is the stored messages after the leading one; a summary made before is told as such.
pub(super) fn transcript(
    lead: Option<&Lead>,
    head: &[Message],
    budget: usize,
    title: Title,
) -> String {
    let results = result_count(head).max(1);
    let each = (budget / results).clamp(200, 1_500);
    let mut out = String::new();

    if let Some(lead) = lead {
        out.push_str(&format!("Earlier summary: {}\n", lead.summary));

        for block in &lead.prompt {
            if let Block::Text(text) = block {
                out.push_str(&format!("Person (their latest request then): {text}\n"));
            }
        }
    }

    for message in head {
        let who = if message.role == Role::User {
            "Person"
        } else {
            "You"
        };

        for block in &message.blocks {
            match block {
                Block::Text(text) => out.push_str(&format!("{who}: {text}\n")),
                Block::ToolUse { name, input, .. } => out.push_str(&format!(
                    "You called {}\n",
                    clip(&title(name, input), TITLE_CHARS)
                )),
                Block::ToolResult {
                    content, is_error, ..
                } => out.push_str(&format!(
                    "Result{}: {}\n",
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
        view(history, &state.spots, state.edited_at, &titled)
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
        let first = note("Read src/main.rs", "fn main() {}\nsecond line\n");

        assert_eq!(
            first,
            note("Read src/main.rs", "fn main() {}\nsecond line\n")
        );
        assert_eq!(
            first,
            "[folded: Read src/main.rs gave 25 bytes in 2 lines, it began \"fn main() {}\". Run the tool again if you need it.]"
        );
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
        let state = FoldState {
            spots: spots.into_iter().collect(),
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

        assert_eq!(view(&history, &HashSet::new(), 0, &titled), history);
        assert_eq!(reasoning(&history), vec![1, 5]);

        let sent = view(&history, &HashSet::new(), 4, &titled);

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

    #[test]
    fn the_latest_request_is_kept_whole_when_the_cut_removes_it() {
        let mut history = long_conversation(10, &"x".repeat(900));
        let last = history.len() - 1;

        // The latest request is followed by more work, so it falls before the cut.
        for index in 0..4 {
            history.extend(pair(&format!("late{index}")));
        }

        let Compaction::Cut(cut) = compaction(&history, &FoldState::default(), 600, 0) else {
            panic!("a cut");
        };

        assert!(cut > last, "the cut is after the latest request");
        assert_eq!(latest_prompt(&history, 0), Some(last));
        assert!(leading(&next_lead("so far", &history, None, cut))
            .blocks
            .contains(&Block::Text("thanks, now the docs".into())));
    }

    #[test]
    fn two_compactions_under_one_request_leave_one_summary_and_one_request() {
        let mut history = vec![Message {
            role: Role::User,
            blocks: vec![Block::Text("do X".into())],
        }];

        for index in 0..8 {
            history.extend(pair(&format!("a{index}")));
        }

        let first = next_lead("S1", &history, None, 9);
        let mut next = vec![leading(&first)];

        next.extend(history[9..].iter().cloned());

        for index in 0..4 {
            next.extend(pair(&format!("b{index}")));
        }

        // The first message is the lead, not something the person wrote.
        assert_eq!(latest_prompt(&next, 1), None);

        let second = next_lead("S2", &next, Some(&first), 9);
        let text = format!("{:?}", leading(&second));

        assert_eq!(text.matches("S2").count(), 1);
        assert!(!text.contains("S1"));
        assert_eq!(text.matches("do X").count(), 1);
        assert_eq!(text.matches("summarised by you").count(), 1);

        // The earlier summary reaches the new one as a summary, never as the person's words.
        let told = transcript(Some(&first), &next[1..9], 10_000, &titled);

        assert!(told.starts_with("Earlier summary: S1\n"));
        assert!(!told.contains("Person: S1") && !told.contains("Person: [The earlier"));
    }

    #[test]
    fn a_request_written_after_a_compaction_replaces_the_one_it_kept() {
        let mut history = vec![Message {
            role: Role::User,
            blocks: vec![Block::Text("do X".into())],
        }];

        for index in 0..6 {
            history.extend(pair(&format!("a{index}")));
        }

        let first = next_lead("S1", &history, None, 7);
        let mut next = vec![leading(&first)];

        next.extend(history[7..].iter().cloned());
        next.push(Message {
            role: Role::User,
            blocks: vec![Block::Text("now Y".into())],
        });
        next.extend(pair("c0"));
        next.extend(pair("c1"));

        // Cut after "now Y": the lead then keeps it, and "do X" is only in the summary the model writes.
        let second = next_lead("S2", &next, Some(&first), 8);

        assert_eq!(second.prompt, vec![Block::Text("now Y".into())]);

        // Cut before it: it stays in the history and the lead keeps no request.
        assert!(next_lead("S2", &next, Some(&first), 3).prompt.is_empty());
    }

    #[test]
    fn the_transcript_names_each_call_by_its_title_and_marks_a_failed_command() {
        let mut history = long_conversation(3, "fine");

        if let Block::ToolResult { content, .. } = &mut history[6].blocks[0] {
            *content = "exit code 2\nboom".into();
        }

        let told = transcript(None, &history, 10_000, &titled);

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
}

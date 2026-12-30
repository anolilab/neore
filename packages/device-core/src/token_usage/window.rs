//! The five hours a plan's limit is counted over, and what one agent used in them on this computer.

use std::sync::atomic::AtomicBool;

use super::clock::{DAY, SECOND};
use super::walk::{self, ChangedAt};
use super::{
    count, merge, now, Agent, Counted, Day, Folders, Limits, Prices, Request, Stopped, Usage,
};

/// How long the window is.
pub(super) const WINDOW: i64 = 5 * HOUR;
const HOUR: i64 = 3_600 * SECOND;
/// How far back the logs are read to find out when a window began.
const LOOK_BACK: i64 = 2 * DAY;

/// Whose window, and what to read it with.
pub struct WindowRequest<'a> {
    pub agent: Agent,
    /// When the window ends, by the agent's own word, in milliseconds since 1970. One that is over says nothing about the next.
    pub ends_at: Option<i64>,
    pub folders: &'a Folders,
    pub prices: &'a Prices,
    pub limits: Limits,
    pub cancel: &'a AtomicBool,
}

/// The window that goes on now, in milliseconds since 1970, and what was used in it so far.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    pub from: i64,
    pub to: i64,
    /// Its rows are of one day, the window.
    pub usage: Usage,
}

/// [`super::read`] for the window that goes on now. `None` when nobody can say which one that is: the agent did not, and the logs do not
/// settle it. It blocks, as `read` does.
pub fn read_window(request: &WindowRequest) -> Result<Option<Window>, Stopped> {
    read_window_at(request, now(), &walk::changed_at)
}

pub(super) fn read_window_at(
    request: &WindowRequest,
    now: i64,
    changed_at: ChangedAt,
) -> Result<Option<Window>, Stopped> {
    let ending = |end: i64| (end > now).then_some((end - WINDOW, end));
    let told = request.ends_at.and_then(ending);
    let (since, until) = told.unwrap_or((now - LOOK_BACK, now + WINDOW));
    let folders = match request.agent {
        Agent::ClaudeCode => Folders {
            claude: request.folders.claude.clone(),
            codex: Vec::new(),
        },
        Agent::Codex => Folders {
            claude: Vec::new(),
            codex: request.folders.codex.clone(),
        },
    };
    let span = |from, to| Day {
        from,
        to,
        key: String::new(),
    };
    let Counted {
        answers,
        codex_window_end,
        usage,
    } = count(
        &Request {
            folders: &folders,
            days: &[span(since, until)],
            neore_sessions: &Default::default(),
            prices: request.prices,
            limits: request.limits,
            cancel: request.cancel,
        },
        now,
        changed_at,
    )?;
    let found = told.or_else(|| match request.agent {
        // Codex writes the plan's window beside every answer. Without one the plan has no such window, or there is no plan.
        Agent::Codex => codex_window_end.and_then(ending),
        // What could not be read may be the answer a window began with.
        Agent::ClaudeCode if usage.unread_files + usage.unread_lines > 0 => None,
        Agent::ClaudeCode => {
            let times = answers.iter().map(|answer| answer.time);

            settled(times.filter(|time| *time >= since).collect(), since, now)
        }
    });

    Ok(found.map(|(from, to)| Window {
        from,
        to,
        usage: Usage {
            rows: merge::rows(answers.into_iter(), &[span(from, to)], request.prices),
            ..usage
        },
    }))
}

/// The window `now` lies in, from the times of every answer after `since`. A window begins with the first answer after the last one
/// ended. When that was is known only after five hours without an answer: whatever window there was before is over then.
///
/// It is counted from the full hour (UTC) before that answer. That is how the provider's windows were seen to behave, and no document says
/// so. As each then ends on a full hour too, no window begins before the last one's end.
fn settled(mut times: Vec<i64>, since: i64, now: i64) -> Option<(i64, i64)> {
    let mut from = None;
    let mut last = since;

    times.sort_unstable();

    for time in times {
        // Once one is known, the next begins with the first answer after its end.
        if time - from.unwrap_or(last) >= WINDOW {
            from = Some(time - time.rem_euclid(HOUR));
        }

        last = time;
    }

    from.map(|from| (from, from + WINDOW))
        .filter(|(from, to)| (*from..*to).contains(&now))
}

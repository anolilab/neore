//! What a person ticks as one: whose logs are read, sent and deleted together.

use serde::{Deserialize, Serialize};

use super::Agent;

/// A further agent is a source of its own, off until the person ticks it: nobody agreed to its folder with the ticks before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(into = "&'static str", try_from = "String")]
pub enum Source {
    /// What the switch asks for by itself.
    ClaudeAndCodex,
    Pi,
    OpenCode,
}

impl Source {
    pub const ALL: [Source; 3] = [Source::ClaudeAndCodex, Source::Pi, Source::OpenCode];

    pub fn agents(self) -> &'static [Agent] {
        match self {
            Source::ClaudeAndCodex => &[Agent::ClaudeCode, Agent::Codex],
            Source::Pi => &[Agent::Pi],
            Source::OpenCode => &[Agent::OpenCode],
        }
    }

    /// Its name in the settings file and for the desktop.
    pub fn name(self) -> &'static str {
        match self {
            Source::ClaudeAndCodex => "claude_codex",
            Source::Pi => "pi",
            Source::OpenCode => "opencode",
        }
    }

    pub fn named(name: &str) -> Option<Source> {
        Source::ALL.into_iter().find(|source| source.name() == name)
    }
}

impl From<Source> for &'static str {
    fn from(source: Source) -> Self {
        source.name()
    }
}

impl TryFrom<String> for Source {
    type Error = &'static str;

    fn try_from(name: String) -> Result<Source, Self::Error> {
        Source::named(&name).ok_or("not an agent whose logs are read")
    }
}

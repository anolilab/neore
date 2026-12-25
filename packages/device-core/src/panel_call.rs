//! A call for something the desktop app shows and drives itself: the browser panel, or the simulators and emulators of this
//! computer. The core judges its shape, asks the desktop for the words, prompts with those and passes on nothing but the token of
//! that description (`engine/panel.rs`).

use serde_json::Value;

/// What a panel call drives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    Browser,
    Simulator,
}

/// One checked call. The input goes to the desktop as it is here.
#[derive(Clone, Debug, PartialEq)]
pub struct PanelRequest {
    pub input: Value,
    pub read_only: bool,
    pub surface: Surface,
    pub tool: &'static str,
}

impl Surface {
    pub fn kind(self) -> &'static str {
        match self {
            Surface::Browser => "browser",
            Surface::Simulator => "simulator",
        }
    }

    pub fn switched_off(self) -> &'static str {
        match self {
            Surface::Browser => "agents may not use the browser panel on this computer",
            Surface::Simulator => "agents may not use the simulators on this computer",
        }
    }

    /// Its name in a sentence.
    pub fn name(self) -> &'static str {
        match self {
            Surface::Browser => "the browser panel",
            Surface::Simulator => "the simulator window",
        }
    }
}

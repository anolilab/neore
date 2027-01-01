//! The project's own agent settings of an approved folder: what the question whether to trust a project shows, and whether the project is still what the person
//! accepted ([`crate::project_settings::files`], where the reasons are). Both read many files: never on the main thread.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::acp::first_party;
use crate::acp_worktree::{consent_for, consent_for_id, project_trusted, SessionRoot};
use crate::engine::{validate_roots, DeviceState};
use crate::project_settings::files::{
    look, look_at_settings, shown_path, trusted_of, Accepted, Look, Standing, TrustedFiles, PROJECT,
};
use crate::project_settings::rules::{alone, Alone};
use crate::project_settings::{found, main_folder};
use crate::store::Settings;
use crate::winpath::strip_verbatim;

/// How long a look may take: before a start or a prompt, and for a question, which looks at the project's worktrees too. The desktop waits a little longer than the first
/// (`untrusted-project.ts#LOOK_MS`, held to it by a test).
const BEFORE_WORK: Duration = Duration::from_secs(10);
const FOR_QUESTION: Duration = Duration::from_secs(30);

/// What the question whether to trust a project is made of, and what a yes to it trusts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLook {
    /// The files as they are now, for `AcpUpdate::TrustProject`. None when not all of them could be read, or they are too many: then nothing nobody typed goes there.
    pub files: Option<TrustedFiles>,
    /// The files that are new, changed or gone since the person last trusted the project, by name and place. None when it is not trusted, or was before its files were kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub news: Option<Vec<String>>,
    /// The files, and the folders of files, that count at all.
    pub places: Vec<String>,
}

/// A folder an agent loads settings from.
struct Site {
    folder: PathBuf,
    /// By which its files are kept ([`TrustedFiles`]).
    place: String,
    /// The agent works in it: it is looked around in, and not only at.
    is_worked_in: bool,
    /// Where it is, behind the name of a file.
    whereabouts: String,
}

impl Site {
    fn look(&self, until: Instant) -> Look {
        if self.is_worked_in {
            look(&self.folder, until)
        } else {
            look_at_settings(&self.folder, until)
        }
    }
}

/// The folder a session works in, first, and those its agent reads besides: for a worktree the approved folder, and the main folder of the repository when that is
/// neither.
fn sites_of(root: &SessionRoot) -> Vec<Site> {
    let folder = PathBuf::from(root.path());
    let approved = PathBuf::from(&root.consent.folder_path);
    let mut sites = vec![match &root.worktree {
        Some(worktree) => Site {
            folder: folder.clone(),
            is_worked_in: true,
            place: worktree.id.clone(),
            whereabouts: format!(" in the worktree on {}", shown_path(&worktree.branch)),
        },
        None => Site {
            folder: folder.clone(),
            is_worked_in: true,
            place: PROJECT.into(),
            whereabouts: String::new(),
        },
    }];

    if root.worktree.is_some() {
        sites.push(Site {
            folder: approved.clone(),
            is_worked_in: false,
            place: PROJECT.into(),
            whereabouts: String::new(),
        });
    }

    if let Some(main) = main_folder(&folder).filter(|main| *main != folder && *main != approved) {
        let path = main.to_string_lossy().into_owned();

        sites.push(Site {
            folder: main,
            is_worked_in: false,
            whereabouts: format!(" in {}", strip_verbatim(&path)),
            place: path,
        });
    }

    sites
}

fn is_first_party(settings: &Settings, agent_key: &str) -> bool {
    settings
        .acp_agents
        .iter()
        .any(|agent| agent.key == agent_key && first_party(&agent.command, &agent.args))
}

/// The approval that covers an agent in a folder that a session names.
fn root_of(settings: &Settings, agent_key: &str, folder: &str) -> Result<SessionRoot, String> {
    let canonical = validate_roots(&[folder.to_owned()])?
        .pop()
        .ok_or("choose a folder")?;

    consent_for(settings, agent_key, &canonical)
        .ok_or_else(|| "the agent is not approved for that folder".into())
}

impl DeviceState {
    /// The files of an approved folder that tell coding agents to run something by themselves, as the refusal of a start names them. Quick: it ends in each place at
    /// the first one.
    pub fn acp_project_settings(&self, folder_id: &str) -> Result<Vec<String>, String> {
        let root = consent_for_id(&self.settings(), None, folder_id, None)
            .ok_or("that folder is not approved for any agent")?;

        Ok(found(Path::new(root.path())))
    }

    /// Looks at all of an approved folder, and at its worktrees, which the same yes covers.
    pub fn acp_project_look(&self, folder_id: &str) -> Result<ProjectLook, String> {
        let until = Instant::now() + FOR_QUESTION;
        let settings = self.settings();
        let root = consent_for_id(&settings, None, folder_id, None)
            .ok_or("that folder is not approved for any agent")?;
        let trusted = settings.acp_project_files.get(folder_id);
        let worktrees = settings
            .acp_worktrees
            .iter()
            .filter_map(|worktree| consent_for_id(&settings, None, folder_id, Some(&worktree.id)))
            .filter(|root| Path::new(root.path()).is_dir());
        let mut looks: Vec<(String, Look)> = Vec::new();
        let mut places: Vec<String> = Vec::new();
        let mut news: Vec<String> = Vec::new();

        for site in std::iter::once(root)
            .chain(worktrees)
            .flat_map(|root| sites_of(&root))
        {
            if looks.iter().any(|(place, _)| *place == site.place) {
                continue;
            }

            let look = site.look(until);

            for place in &look.places {
                if !places.contains(place) {
                    places.push(place.clone());
                }
            }

            if trusted.is_some() {
                let is_shown = |name: &str| {
                    // Named already, for the project: this is the same text.
                    looks.first().is_some_and(|(_, project)| {
                        look.files
                            .get(name)
                            .is_some_and(|found| project.files.get(name) == Some(found))
                    })
                };

                news.extend(
                    look.differences(Accepted::of(trusted, &site.place))
                        .into_iter()
                        .filter(|(name, _)| !is_shown(name))
                        .map(|(name, how)| {
                            format!("{} ({how}){}", shown_path(&name), site.whereabouts)
                        }),
                );
            }

            looks.push((site.place, look));
        }

        Ok(ProjectLook {
            files: trusted_of(&looks),
            news: trusted.map(|_| news),
            places,
        })
    }

    /// Compares the project the agent works in with what the person accepted of it, for work that begins while nobody looks: asked before its agent starts and again
    /// before each prompt, by whoever begins it. `folder` is the session's own: an approved folder or a worktree of one. Neore's own agent reads none of these files.
    pub fn acp_project_standing(&self, agent_key: &str, folder: &str) -> Result<Standing, String> {
        let settings = self.settings();

        if is_first_party(&settings, agent_key) {
            return Ok(Standing::None);
        }

        let root = root_of(&settings, agent_key, folder)?;
        let folder_id = &root.consent.folder_id;
        let trusted = settings.acp_project_files.get(folder_id);
        let until = Instant::now() + BEFORE_WORK;
        let looks: Vec<(String, Look)> = sites_of(&root)
            .into_iter()
            .map(|site| {
                let look = site.look(until);

                (site.place, look)
            })
            .collect();
        let is_as_accepted = looks
            .iter()
            .all(|(place, look)| look.differences(Accepted::of(trusted, place)).is_empty());

        Ok(if !is_as_accepted {
            if project_trusted(&settings, folder_id) {
                Standing::Changed
            } else {
                Standing::Untrusted
            }
        } else if !looks.iter().all(|(_, look)| look.is_whole) {
            Standing::Unknown
        } else if looks.iter().any(|(_, look)| look.has_reason()) {
            Standing::Same
        } else {
            Standing::None
        })
    }

    /// What an agent needs to work in a folder without the project's own settings. None where that cannot be said: the project then counts with them.
    pub fn acp_project_alone(
        &self,
        agent_key: &str,
        folder: &str,
    ) -> Result<Option<Alone>, String> {
        let settings = self.settings();
        let root = root_of(&settings, agent_key, folder)?;
        let mut folders: Vec<PathBuf> = sites_of(&root)
            .into_iter()
            .map(|site| site.folder)
            .collect();
        let worked_in = folders.remove(0);

        Ok(alone(&worked_in, &folders))
    }
}

#[cfg(test)]
mod tests;

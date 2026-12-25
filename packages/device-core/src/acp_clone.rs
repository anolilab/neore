//! What a backend-sent `acp_clone` may ask for: a repository over https, and the name of the folder it lands in.
//!
//! The backend names a repository; this decides whether it is one the computer will fetch and what the new folder is
//! called. Both come from the text alone, so neither can be steered by the call: the folder is always a new child of a
//! folder the person already shared, named after the repository, never after anything else in the input.

/// Hosts a clone may name. A short list, not "any https host": the call is signed by the backend, but a clone fetches
/// and writes whatever the address serves, so the computer keeps its own idea of where that may come from.
///
/// The backend (`backend/lunora/acp/lib/clone-repo.ts`) and the desktop's push (`apps/desktop/src/acp/commit.ts`) judge an
/// address by the same rules; `tests/common/repo-addresses.json` is read by the tests of all three.
const HOSTS: [&str; 5] = [
    "bitbucket.org",
    "codeberg.org",
    AZURE_HOST,
    "github.com",
    GITLAB_HOST,
];

const AZURE_HOST: &str = "dev.azure.com";
/// The one host whose repositories may lie in groups inside groups.
const GITLAB_HOST: &str = "gitlab.com";
/// The most parts of a path there: the group, up to four subgroups, the repository.
const GITLAB_PARTS_MAX: usize = 6;
/// Names GitLab gives no project, and `-`, which ends a project's path. In a longer path one of them says that the address is of
/// a page (`group/repo/-/tree/main`, `group/repo/tree/main`), not of a repository.
const GITLAB_RESERVED: [&str; 18] = [
    "-",
    "badges",
    "blame",
    "blob",
    "builds",
    "commits",
    "create",
    "create_dir",
    "edit",
    "files",
    "find_file",
    "new",
    "preview",
    "raw",
    "refs",
    "tree",
    "update",
    "wikis",
];

/// The longest address accepted, in bytes.
const URL_MAX: usize = 300;
/// The longest folder name made from a repository.
const NAME_MAX: usize = 100;

/// A repository to clone, in the one form git is run with: no credentials, no port, no query, https.
#[derive(Debug, PartialEq, Eq)]
pub struct Repo {
    /// The folder created inside the shared folder.
    pub directory: String,
    /// `https://<host>/<owner>/<name>.git`, or `https://dev.azure.com/<organization>/<project>/_git/<name>`
    pub url: String,
}

fn is_name_char(character: char) -> bool {
    character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
}

/// A path segment of an owner or repository: letters, digits, `-`, `_` and `.`, never `.`/`..`-only or a leading dot.
fn segment(text: &str) -> Option<&str> {
    let ok = !text.is_empty()
        && text.len() <= NAME_MAX
        && !text.starts_with('.')
        && text.chars().all(is_name_char);

    ok.then_some(text)
}

const BAD: &str = "a clone names a repository by its https address";

/// `<owner>/<name>`, and on GitLab `<group>/<subgroups>/<name>`, with an optional `.git`.
fn owner_and_name(host: &str, path: &str) -> Option<Repo> {
    let path = path.strip_suffix(".git").unwrap_or(path);
    let parts = path
        .split('/')
        .map(segment)
        .collect::<Option<Vec<&str>>>()?;
    let nested = host == GITLAB_HOST
        && (3..=GITLAB_PARTS_MAX).contains(&parts.len())
        && !parts.iter().any(|part| GITLAB_RESERVED.contains(part));

    if parts.len() != 2 && !nested {
        return None;
    }

    Some(Repo {
        directory: (*parts.last()?).to_owned(),
        url: format!("https://{host}/{path}.git"),
    })
}

/// A project's or repository's name on Azure DevOps as a person reads it. It may hold spaces, which the address has as `%20`; any
/// other escape is refused.
fn azure_name(text: &str) -> Option<String> {
    let name = text.replace("%20", " ");
    let plain = segment(&name.replace(' ', "_")).is_some()
        && !text.contains(' ')
        && name.trim() == name
        && !matches!(text, "_apis" | "_git");

    plain.then_some(name)
}

/// `<organization>/<project>/_git/<name>`. The clone address Azure DevOps offers has the organization as a user name too, which is no
/// credential: it is dropped, and any other user name is refused.
fn azure(user: Option<&str>, path: &str) -> Option<Repo> {
    let [organization, project, "_git", name] = path.split('/').collect::<Vec<_>>()[..] else {
        return None;
    };

    segment(organization)?;
    azure_name(project)?;

    if user.is_some_and(|user| !user.eq_ignore_ascii_case(organization)) {
        return None;
    }

    Some(Repo {
        directory: azure_name(name)?,
        url: format!("https://{AZURE_HOST}/{path}"),
    })
}

/// Reads the https address of a repository on one of [`HOSTS`] (a trailing `/` is dropped) with no credential, port, query or
/// fragment. `Err` is a phrase for the thread.
pub fn parse(address: &str) -> Result<Repo, &'static str> {
    if address.len() > URL_MAX || address.chars().any(char::is_control) {
        return Err(BAD);
    }

    let rest = address.strip_prefix("https://").ok_or(BAD)?;
    let (authority, path) = rest.split_once('/').ok_or(BAD)?;
    let (user, host) = match authority.split_once('@') {
        Some((user, AZURE_HOST)) => (Some(user), AZURE_HOST),
        _ => (None, authority),
    };

    // Credentials, a port, an IPv6 literal or anything else odd in the host part fails the list.
    if !HOSTS.contains(&host) {
        return Err("that host is not one a clone may name");
    }

    let path = path.strip_suffix('/').unwrap_or(path);
    let repo = if host == AZURE_HOST {
        azure(user, path)
    } else {
        owner_and_name(host, path)
    };

    // The form git is run with is longer than the address when that had no `.git`: it is what the limit is about.
    repo.filter(|repo| repo.url.len() <= URL_MAX).ok_or(BAD)
}

/// The command a signed `acp_clone` becomes. Needs the device state, which only the keychain build has.
#[cfg(feature = "keychain")]
mod command {
    use serde_json::Value;

    use crate::acp_call::{id_of, refusal, AcpCommand};
    use crate::acp_worktree::{consent_for_id, SessionRoot};
    use crate::engine::DeviceState;
    use crate::store::Host;

    impl DeviceState {
        /// A clone lands inside a folder the person shared with some coding agent, by the id the offers named. A server's
        /// folders are not reached this way: the clone runs on this computer.
        pub(crate) fn acp_clone_command(
            &self,
            input: &Value,
            host: Option<&Host>,
        ) -> Result<AcpCommand, String> {
            if host.is_some() {
                return refusal("a clone runs on this computer, not on a server");
            }

            let Some(folder_id) = id_of(input, "folderId") else {
                return refusal("a clone names a folder");
            };
            let repo = match input.get("repo").and_then(Value::as_str) {
                Some(address) => match crate::acp_clone::parse(address) {
                    Ok(repo) => repo,
                    Err(reason) => return refusal(reason),
                },
                None => return refusal("a clone names a repository"),
            };
            // Always the approved folder itself, even for a worktree thread: the clone lands in the shared folder.
            match consent_for_id(&self.settings(), None, &folder_id, None) {
                Some(SessionRoot { consent, .. }) => Ok(AcpCommand::Clone {
                    directory: repo.directory,
                    folder_id,
                    folder_label: consent.folder_label,
                    folder_path: consent.folder_path,
                    url: repo.url,
                }),
                None => refusal("not approved on this computer"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Expected {
        directory: String,
        url: String,
    }

    #[derive(serde::Deserialize)]
    struct Row {
        address: String,
        expect: Option<Expected>,
    }

    #[test]
    fn every_address_of_the_shared_table_is_judged_as_it_says() {
        let rows: Vec<Row> =
            serde_json::from_str(include_str!("../tests/common/repo-addresses.json")).unwrap();

        assert!(rows.len() > 80);

        for Row { address, expect } in rows {
            assert_eq!(
                parse(&address).ok(),
                expect.map(|Expected { directory, url }| Repo { directory, url }),
                "{address:?}"
            );
        }
    }

    #[test]
    fn the_longest_commit_detail_with_the_longest_address_can_be_signed() {
        let address = format!(
            "https://gitlab.com/{}/{}/{}",
            "a".repeat(92),
            "b".repeat(92),
            "c".repeat(91)
        );
        let repo = parse(&address).unwrap();

        assert_eq!(repo.url.len(), URL_MAX);

        let detail = format!("{}\t{}\t{}", "x".repeat(200), "f".repeat(64), repo.url);

        assert!(detail.len() <= crate::acp_commit::DETAIL_MAX);
        assert_eq!(crate::acp_commit::detail(&detail), Ok(detail.clone()));
    }
}

//! What a backend-sent `acp_clone` may ask for: a repository over https, and the name of the folder it lands in.
//!
//! The backend names a repository; this decides whether it is one the computer will fetch and what the new folder is
//! called. Both come from the text alone, so neither can be steered by the call: the folder is always a new child of a
//! folder the person already shared, named after the repository, never after anything else in the input.

/// Hosts a clone may name. A short list, not "any https host": the call is signed by the backend, but a clone fetches
/// and writes whatever the address serves, so the computer keeps its own idea of where that may come from.
const HOSTS: [&str; 4] = ["bitbucket.org", "codeberg.org", "github.com", "gitlab.com"];

/// The longest address accepted, in bytes.
const URL_MAX: usize = 300;
/// The longest folder name made from a repository.
const NAME_MAX: usize = 100;

/// A repository to clone, in the one form git is run with: no credentials, no port, no query, https.
#[derive(Debug, PartialEq, Eq)]
pub struct Repo {
    /// The folder created inside the shared folder.
    pub directory: String,
    /// `https://<host>/<owner>/<name>.git`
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

/// Reads `https://<host>/<owner>/<name>` (with an optional `.git` and a trailing `/`). `Err` is a phrase for the thread.
pub fn parse(address: &str) -> Result<Repo, &'static str> {
    const BAD: &str = "a clone names a repository by its https address";

    if address.len() > URL_MAX || address.chars().any(char::is_control) {
        return Err(BAD);
    }

    let rest = address.strip_prefix("https://").ok_or(BAD)?;
    let (host, path) = rest.split_once('/').ok_or(BAD)?;

    // Credentials, a port, an IPv6 literal or anything else odd in the host part fails the list.
    if !HOSTS.contains(&host) {
        return Err("that host is not one a clone may name");
    }

    let path = path.strip_suffix('/').unwrap_or(path);
    let path = path.strip_suffix(".git").unwrap_or(path);
    let mut parts = path.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(BAD);
    };
    let (Some(owner), Some(name)) = (segment(owner), segment(name)) else {
        return Err(BAD);
    };

    Ok(Repo {
        directory: name.to_owned(),
        url: format!("https://{host}/{owner}/{name}.git"),
    })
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

    #[test]
    fn an_https_address_gives_the_clone_url_and_the_folder_name() {
        for address in [
            "https://github.com/anolilab/neore",
            "https://github.com/anolilab/neore.git",
            "https://github.com/anolilab/neore/",
        ] {
            assert_eq!(
                parse(address),
                Ok(Repo {
                    directory: "neore".into(),
                    url: "https://github.com/anolilab/neore.git".into(),
                })
            );
        }
    }

    #[test]
    fn anything_that_is_not_a_plain_https_address_is_refused() {
        for address in [
            "http://github.com/a/b",
            "git@github.com:a/b.git",
            "ssh://github.com/a/b",
            "file:///etc",
            "/etc/passwd",
            "https://someone@github.com/a/b",
            "https://github.com:8443/a/b",
            "https://github.com.evil.example/a/b",
            "https://example.com/a/b",
            "https://github.com/a",
            "https://github.com/a/b/c",
            "https://github.com/a/b?x=1",
            "https://github.com/a/b#frag",
            "https://github.com/../b",
            "https://github.com/a/..",
            "https://github.com/a/.hidden",
            "https://github.com/a/b c",
            "https://github.com/a/b\n",
            "https://github.com/a/%2e%2e",
            "https://github.com//b",
            "",
        ] {
            assert!(parse(address).is_err(), "{address:?} must be refused");
        }
    }

    #[test]
    fn the_folder_name_never_leaves_the_shared_folder() {
        let repo = parse("https://gitlab.com/group/some-repo_2.x").unwrap();

        assert_eq!(repo.directory, "some-repo_2.x");
        assert!(!repo.directory.contains('/'));
    }
}

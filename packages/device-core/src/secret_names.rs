//! Names of files that hold credentials, which a viewer of a folder must list but never open.
//!
//! One list for every reader of a person's folder that shows contents (the files view today). A path is secret when
//! ANY of its segments is: a key file inside `.ssh/` is secret by its folder, and a folder called `id_rsa.d` by its
//! name. Names are compared without regard to case, since the file systems of macOS and Windows do the same.

/// Folders whose whole content is secret.
const SECRET_FOLDERS: &[&str] = &[".git", ".ssh", ".aws", ".gnupg"];
/// `.env.<anything>` is secret except these templates.
const ENV_TEMPLATES: &[&str] = &[".env.example", ".env.sample", ".env.template"];
const SECRET_EXTENSIONS: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"];
const SECRET_PREFIXES: &[&str] = &["id_rsa", "id_ed25519", "id_ecdsa", "credentials"];
const SECRET_FILES: &[&str] = &[".npmrc", ".netrc", ".pgpass"];

/// The name as a case-insensitive file system reads it. A plain lower-casing misses spellings those systems fold to ASCII
/// (`ſ` U+017F is `s`, so `.ſsh` opens `.ssh`); going up to upper case and back down folds them too, and over-folding only
/// refuses a few more odd names.
pub(crate) fn folded(name: &str) -> String {
    name.chars()
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .collect()
}

/// Whether one path segment is the name of a secret file or folder.
pub fn is_secret_name(name: &str) -> bool {
    let name = folded(name);

    if SECRET_FOLDERS.contains(&name.as_str()) || SECRET_FILES.contains(&name.as_str()) {
        return true;
    }

    if name == ".env" || (name.starts_with(".env.") && !ENV_TEMPLATES.contains(&name.as_str())) {
        return true;
    }

    SECRET_EXTENSIONS
        .iter()
        .any(|extension| name.ends_with(extension))
        || SECRET_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

/// Whether any segment of a relative, `/`-separated path is secret.
pub fn is_secret_path(path: &str) -> bool {
    path.split('/')
        .any(|segment| !segment.is_empty() && is_secret_name(segment))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_listed_names_are_secret_whatever_their_case() {
        for name in [
            ".env",
            ".ENV",
            ".env.local",
            ".env.production",
            "server.pem",
            "SERVER.PEM",
            "tls.key",
            "store.p12",
            "store.pfx",
            "release.jks",
            "debug.keystore",
            "vault.kdbx",
            "id_rsa",
            // Spellings a case-insensitive volume folds to the same file.
            ".\u{17f}sh",
            "credential\u{17f}.json",
            "tls.\u{212a}ey",
            "id_rsa.pub",
            "id_ed25519",
            "id_ed25519_work",
            "id_ecdsa",
            ".npmrc",
            ".netrc",
            ".pgpass",
            "credentials",
            "credentials.json",
            "Credentials.csv",
            ".git",
            ".ssh",
            ".aws",
            ".gnupg",
        ] {
            assert!(is_secret_name(name), "{name}");
        }
    }

    #[test]
    fn the_env_templates_and_ordinary_names_are_not() {
        for name in [
            ".env.example",
            ".env.SAMPLE",
            ".env.template",
            ".environment",
            "environment.ts",
            "README.md",
            "src",
            "key.ts",
            "monkey.rs",
            "a.pem.txt",
            ".gitignore",
            ".github",
            "ssh.md",
            "my_credentials_doc.md",
        ] {
            assert!(!is_secret_name(name), "{name}");
        }
    }

    #[test]
    fn a_path_is_secret_when_any_segment_is() {
        assert!(is_secret_path(".git/config"));
        assert!(is_secret_path("a/b/.ssh/known_hosts"));
        assert!(is_secret_path("deploy/.AWS/config"));
        assert!(is_secret_path("a/.env"));
        assert!(is_secret_path("keys/prod.pem"));
        assert!(!is_secret_path("src/lib/a.ts"));
        assert!(!is_secret_path("a/.env.example"));
        assert!(!is_secret_path(""));
    }

    #[test]
    fn the_shared_table_gives_the_answers_the_desktop_tests_read_it_to_give() {
        // `apps/desktop/src/acp/testing/move-secret.test.ts` reads the same file: the stand-in the move tests use cannot drift from this rule.
        let rows: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../tests/common/secret_names.json")).unwrap();

        assert!(!rows.is_empty());

        for row in rows {
            let path = row["path"].as_str().unwrap();

            assert_eq!(is_secret_path(path), row["secret"] == true, "{path}");
        }
    }
}

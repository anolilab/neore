//! Where the OS keeps a person's own configuration, found from the environment: the one rule the agent's config file, the
//! paired host's record and the shell sandbox's idea of a home folder all use. A variable that is not an absolute path is
//! ignored, because it would be resolved against the launch directory, which may be a project.

use std::ffi::OsString;
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Mac,
    Other,
}

impl Platform {
    pub fn current() -> Platform {
        if cfg!(windows) {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::Mac
        } else {
            Platform::Other
        }
    }
}

/// The variable `get` is asked, when it names an absolute path.
pub(crate) fn absolute(get: &impl Fn(&str) -> Option<OsString>, name: &str) -> Option<PathBuf> {
    get(name)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

/// The person's home folder: an absolute path that is not a whole drive.
pub fn home(platform: Platform, get: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    absolute(
        &get,
        if platform == Platform::Windows {
            "USERPROFILE"
        } else {
            "HOME"
        },
    )
    .filter(|path| path.parent().is_some())
}

/// The folder for per-user configuration: `Library/Application Support` on macOS, `%APPDATA%` on Windows and
/// `$XDG_CONFIG_HOME` (else `~/.config`) elsewhere. A caller appends the name of its own folder.
pub fn config_folder(
    platform: Platform,
    get: impl Fn(&str) -> Option<OsString>,
) -> Option<PathBuf> {
    let under_home = |parts: &[&str]| {
        home(platform, &get).map(|home| parts.iter().fold(home, |path, part| path.join(part)))
    };

    match platform {
        Platform::Windows => {
            absolute(&get, "APPDATA").or_else(|| under_home(&["AppData", "Roaming"]))
        }
        Platform::Mac => under_home(&["Library", "Application Support"]),
        Platform::Other => absolute(&get, "XDG_CONFIG_HOME").or_else(|| under_home(&[".config"])),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> PathBuf {
        std::env::temp_dir()
    }

    fn env(pairs: Vec<(&'static str, OsString)>) -> impl Fn(&str) -> Option<OsString> {
        move |name| {
            pairs
                .iter()
                .find(|(known, _)| *known == name)
                .map(|(_, value)| value.clone())
        }
    }

    #[test]
    fn the_folder_comes_from_the_os_and_a_relative_variable_is_ignored() {
        let (base, cfg) = (base(), base().join("cfg"));

        assert_eq!(
            config_folder(Platform::Other, env(vec![("HOME", base.clone().into())])),
            Some(base.join(".config"))
        );
        assert_eq!(
            config_folder(
                Platform::Other,
                env(vec![
                    ("HOME", base.clone().into()),
                    ("XDG_CONFIG_HOME", cfg.clone().into()),
                ])
            ),
            Some(cfg.clone())
        );

        // Relative and empty values would be resolved against the launch directory: not used.
        for bad in ["project/.config", ""] {
            assert_eq!(
                config_folder(
                    Platform::Other,
                    env(vec![
                        ("HOME", base.clone().into()),
                        ("XDG_CONFIG_HOME", bad.into()),
                    ])
                ),
                Some(base.join(".config")),
                "{bad:?}"
            );
        }

        assert_eq!(
            config_folder(
                Platform::Mac,
                env(vec![
                    ("HOME", base.clone().into()),
                    ("XDG_CONFIG_HOME", cfg.into()),
                ])
            ),
            Some(base.join("Library").join("Application Support"))
        );
        assert_eq!(
            config_folder(
                Platform::Windows,
                env(vec![
                    ("USERPROFILE", base.clone().into()),
                    ("APPDATA", "relative".into()),
                ])
            ),
            Some(base.join("AppData").join("Roaming"))
        );
        assert_eq!(
            config_folder(
                Platform::Windows,
                env(vec![("APPDATA", base.join("roaming").into())])
            ),
            Some(base.join("roaming"))
        );
    }

    #[test]
    fn a_home_that_is_not_an_absolute_folder_is_not_guessed() {
        assert_eq!(config_folder(Platform::Other, env(vec![])), None);
        assert_eq!(
            config_folder(Platform::Other, env(vec![("HOME", "relative".into())])),
            None
        );
        assert_eq!(home(Platform::Other, env(vec![("HOME", "".into())])), None);

        let root = std::path::Path::new(if cfg!(windows) { r"C:\" } else { "/" });

        assert_eq!(
            home(Platform::Other, env(vec![("HOME", root.into())])),
            None,
            "a whole drive is not a home"
        );
    }
}

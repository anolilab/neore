//! The page-orientation model (`ocr` builds). xberg's `auto-rotate-tract` classifies a page as turned 0, 90, 180
//! or 270 degrees with a pinned PP-LCNet model and straightens it before Tesseract reads it. The model is read
//! from the Hugging Face cache; `Dockerfile.ocr` bakes it in and sets `HF_HOME` and `HF_HUB_OFFLINE=1`, so
//! nothing is fetched at run time. Without the file xberg would skip the rotation, so the server checks for it
//! at startup instead and refuses to start when it is offline and the file is missing.

use std::path::PathBuf;

/// xberg 1.5.5's pinned model: `PADDLE_MODELS_REPO_ID`, `PADDLE_MODELS_REVISION` and the detector's file.
/// Update all three with an xberg bump (the Dockerfile has the same pin and the file's SHA-256).
const REPO_DIR: &str = "models--xberg-io--paddleocr-onnx-models";
const REVISION: &str = "bc5ec866cf0e798e667808dfa51b0ba8ad0dafc8";
const FILE: &str = "v2/classifiers/PP-LCNet_x1_0_doc_ori.onnx";
const SIZE: u64 = 6_785_465;
/// Checked only by the Dockerfiles and the CI step, and by a test that they all name the same pin.
#[cfg(test)]
const SHA256: &str = "6b742aebce6f0f7f71f747931ac7becfc7c96c51641e14943b291eeb334e7947";

/// The Hugging Face hub cache directory, by hf-hub's precedence, for the variables the child process keeps
/// (`clean_env`): `HOME` and `XDG_CACHE_HOME` are not among them, so a model found through them would not be
/// found by the child.
fn hub_cache(var: &impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let set = |name: &str| {
        var(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };

    set("HF_HUB_CACHE")
        .or_else(|| set("HUGGINGFACE_HUB_CACHE"))
        .or_else(|| set("HF_HOME").map(|home| home.join("hub")))
}

/// Whether Hugging Face network access is switched off, as xberg reads it.
fn offline(var: &impl Fn(&str) -> Option<String>) -> bool {
    ["HF_HUB_OFFLINE", "HUGGINGFACE_HUB_OFFLINE"]
        .iter()
        .any(|name| {
            var(name).is_some_and(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "1" | "on" | "yes" | "true"
                )
            })
        })
}

/// `Ok` when the server may start. Offline, the model file must be in the cache, whole; online xberg
/// downloads it on first use, which the log says.
pub(crate) fn check(var: impl Fn(&str) -> Option<String>) -> Result<(), String> {
    let path = hub_cache(&var).map(|cache| {
        cache
            .join(REPO_DIR)
            .join("snapshots")
            .join(REVISION)
            .join(FILE)
    });
    let present = path
        .as_ref()
        .is_some_and(|path| std::fs::metadata(path).is_ok_and(|meta| meta.len() == SIZE));

    if present {
        return Ok(());
    }

    let wanted = path.map_or_else(
        || "(no cache directory)".to_owned(),
        |path| path.display().to_string(),
    );

    if offline(&var) {
        return Err(format!(
            "the page-orientation model is missing or the wrong size: {wanted} (HF_HUB_OFFLINE is on, so it is not fetched); \
             Dockerfile.ocr bakes it in"
        ));
    }

    eprintln!(
        "document-parser: the page-orientation model is not cached ({wanted}); xberg downloads it on first use"
    );

    Ok(())
}

/// Reads a small blank picture the way a scan is read and looks for the orientation xberg records when its
/// classifier ran. A classifier that cannot load (the model file is unreadable, a certificate store is
/// missing for the Hugging Face client) is only a tracing warning in xberg, and the page is then read as it
/// lies: this makes it a refusal to start. Only offline: online, xberg downloads the model on first use.
pub(crate) async fn probe(var: impl Fn(&str) -> Option<String>) -> Result<(), String> {
    if !offline(&var) {
        return Ok(());
    }

    let response = super::extract_document_with(
        include_bytes!("orientation_probe.png").to_vec(),
        "image/png".to_owned(),
        super::ContentFormat::Plain,
        &super::ExtractOptions {
            limits: super::limits(1),
            ocr: true,
            allow_empty: true,
            ..super::ExtractOptions::worker()
        },
    )
    .await
    .map_err(|failure| {
        format!("the page-orientation probe failed to read its picture: {failure:?}")
    })?;

    if response.metadata["additional"]
        .get("orientation_degrees")
        .is_some()
    {
        Ok(())
    } else {
        Err("the page-orientation model did not load (xberg recorded no orientation for a probe picture)".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        }
    }

    #[test]
    fn the_cache_directory_follows_hf_hubs_precedence() {
        let cache = |pairs: &[(&str, &str)]| hub_cache(&env(pairs));

        assert_eq!(
            cache(&[("HF_HUB_CACHE", "/a"), ("HF_HOME", "/b"), ("HOME", "/c")]),
            Some(PathBuf::from("/a"))
        );
        assert_eq!(cache(&[("HF_HOME", "/b")]), Some(PathBuf::from("/b/hub")));
        assert_eq!(cache(&[("HOME", "/c")]), None);
        assert_eq!(cache(&[]), None);
    }

    #[test]
    fn offline_with_no_model_refuses_to_start_and_online_does_not() {
        let missing = ["HF_HOME", "/nonexistent-neore-hf"];
        let offline_env = [(missing[0], missing[1]), ("HF_HUB_OFFLINE", "1")];
        let error = check(env(&offline_env)).unwrap_err();

        assert!(error.contains("page-orientation model"), "{error}");
        assert!(check(env(&[(missing[0], missing[1])])).is_ok());
    }

    /// The probe passes with the model and the Tesseract data in place (the same ones the rotation tests need).
    #[test]
    fn the_probe_sees_the_classifier_run() {
        if !super::super::ocr_tests::installed() || !super::super::ocr_tests::model_installed() {
            return;
        }

        let result =
            super::super::super::test_fixtures::block_on(probe(|name| std::env::var(name).ok()));

        assert!(result.is_ok(), "{result:?}");
    }

    /// The Dockerfiles and the CI job fetch the model this file looks for: same revision, same SHA-256.
    #[test]
    fn the_images_and_ci_pin_the_same_model() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let read = |path: &str| std::fs::read_to_string(root.join(path)).unwrap_or_default();
        let pinned = |text: &str, key: &str| {
            text.lines()
                .filter_map(|line| line.trim().strip_prefix(key))
                .map(|value| value.trim_matches('"').to_owned())
                .collect::<Vec<_>>()
        };

        for dockerfile in ["Dockerfile", "Dockerfile.ocr"] {
            let text = read(dockerfile);

            assert_eq!(
                pinned(&text, "ARG ORIENTATION_REVISION="),
                [REVISION],
                "{dockerfile}"
            );
            assert_eq!(
                pinned(&text, "ARG ORIENTATION_SHA256="),
                [SHA256],
                "{dockerfile}"
            );
        }

        // The workflow is not in the Docker build context, so a checkout without it skips this half.
        let workflow = read("../../.github/workflows/test.yml");

        if !workflow.is_empty() {
            assert_eq!(pinned(&workflow, "REV: "), [REVISION]);
            assert_eq!(pinned(&workflow, "SHA: "), [SHA256]);
        }
    }

    #[test]
    fn a_model_of_the_right_size_is_found() {
        let dir = std::env::temp_dir().join(format!("neore-orientation-{}", std::process::id()));
        let file = dir
            .join("hub")
            .join(REPO_DIR)
            .join("snapshots")
            .join(REVISION)
            .join(FILE);

        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, vec![0_u8; usize::try_from(SIZE).unwrap()]).unwrap();

        let home = dir.display().to_string();
        let found = check(env(&[("HF_HOME", &home), ("HF_HUB_OFFLINE", "1")]));

        std::fs::remove_dir_all(&dir).unwrap();
        assert!(found.is_ok(), "{found:?}");
    }
}

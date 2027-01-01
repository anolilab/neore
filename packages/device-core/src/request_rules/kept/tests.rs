use super::*;

/// `(place in the project, kept out, runs later)`.
const TABLE: &[(&str, bool, bool)] = &[
    // Ordinary work.
    ("src/main.rs", false, false),
    ("docs/guide.md", false, false),
    ("src/hooks/use-thing.ts", false, false),
    ("src/config/index.ts", false, false),
    (".editorconfig", false, false),
    ("assets/.gitkeep", false, false),
    (".changeset/quick-fox.md", false, false),
    ("README.md", false, false),
    ("src/header.ts", false, false),
    ("src/contest.ts", false, false),
    // Changed, and told: the person's own work runs them.
    ("package.json", false, true),
    ("packages/ui/package.json", false, true),
    ("Makefile", false, true),
    ("vite.config.ts", false, true),
    ("src/a.test.tsx", false, true),
    ("src/a_test.go", false, true),
    ("tests/test_a.py", false, true),
    ("conftest.py", false, true),
    ("build.rs", false, true),
    ("Dockerfile.dev", false, true),
    ("test.js", false, true),
    ("src/spec.rb", false, true),
    ("src/FooTest.java", false, true),
    ("src/latest.ts", false, false),
    ("gulpfile.js", false, true),
    ("Vagrantfile", false, true),
    ("noxfile.py", false, true),
    ("tasks.py", false, true),
    ("Pipfile", false, true),
    ("nx.json", false, true),
    ("Package.swift", false, true),
    ("mix.exs", false, true),
    ("build.sbt", false, true),
    ("build.zig", false, true),
    ("MODULE.bazel", false, true),
    ("WORKSPACE", false, true),
    ("tools/rules.bzl", false, true),
    ("cmake/find.cmake", false, true),
    ("ios/Podfile", false, true),
    ("go.work", false, true),
    ("App.xcodeproj/project.pbxproj", false, true),
    ("scripts/release.mjs", false, true),
    ("tools/run.sh", false, true),
    // git and its hooks, wherever they are.
    (".git", true, false),
    (".git/hooks/pre-commit", true, false),
    ("vendor/lib/.git/config", true, false),
    (".gitattributes", true, false),
    (".gitmodules", true, false),
    (".husky/pre-commit", true, false),
    (".husky/_/husky.sh", true, true),
    (".githooks/pre-push", true, false),
    (".pre-commit-config.yaml", true, false),
    ("lefthook.yml", true, false),
    ("captainhook.json", true, false),
    ("hk.pkl", true, false),
    ("prek.toml", true, false),
    ("vendor/repo/HEAD", true, false),
    // CI.
    (".github/workflows/ci.yml", true, false),
    (".github/actions/setup/action.yml", true, false),
    ("tools/setup/action.yaml", true, false),
    (".gitlab-ci.yml", true, false),
    (".circleci/config.yml", true, false),
    ("Jenkinsfile", true, false),
    ("Jenkinsfile.release", true, false),
    ("azure-pipelines.yml", true, false),
    ("vercel.json", true, false),
    ("netlify.toml", true, false),
    ("amplify.yml", true, false),
    ("bitrise.yml", true, false),
    ("wercker.yml", true, false),
    ("cloudbuild.json", true, false),
    ("docs/CODEOWNERS", true, false),
    // Editors.
    (".vscode/tasks.json", true, false),
    (".idea/workspace.xml", true, false),
    ("neore.code-workspace", true, false),
    (".devcontainer/devcontainer.json", true, false),
    // Package managers.
    (".npmrc", true, false),
    ("packages/ui/.npmrc", true, false),
    (".yarnrc.yml", true, false),
    (".pnpmfile.cjs", true, false),
    ("pnpm-workspace.yaml", true, false),
    ("pnpm-lock.yaml", true, false),
    ("patches/left-pad.patch", true, false),
    ("Cargo.lock", true, false),
    ("deno.lock", true, false),
    ("pdm.lock", true, false),
    ("go.sum", true, false),
    ("binding.gyp", true, false),
    ("requirements.txt", true, false),
    ("requirements-dev.txt", true, false),
    ("requirements/base.in", true, false),
    ("docs/requirements.md", false, false),
    ("gradle/verification-metadata.xml", true, false),
    // What a tool filled, for a project that does not ignore it.
    ("node_modules/left-pad/readme.md", true, false),
    ("packages/ui/Node_Modules/a.txt", true, false),
    ("venv/lib/python3.13/site-packages/a.txt", true, false),
    ("vendor/lib/a.go", true, false),
    ("src/vendors/list.ts", false, false),
    ("tools/patches/a/b.patch", true, false),
    (".cargo/config.toml", true, false),
    // What a shell reads as it enters the folder.
    (".envrc", true, false),
    (".env", true, false),
    (".mise.toml", true, false),
    ("mise.toml", true, false),
    ("mise.local.toml", true, false),
    ("mise/config.toml", true, false),
    (".tool-versions", true, false),
    ("flake.nix", true, false),
    (".zshrc", true, false),
    // Agents.
    ("AGENTS.md", true, false),
    ("AGENT.md", true, false),
    ("CRUSH.md", true, false),
    ("crush.local.md", true, false),
    ("replit.md", true, false),
    ("packages/ui/CLAUDE.md", true, false),
    (".claude/settings.json", true, false),
    (".codex/config.toml", true, false),
    (".mcp.json", true, false),
    ("mcp.json", true, false),
    (".neore/hooks.json", true, false),
    (".a-tool-of-next-year/run.json", true, false),
    (".changeset/config.json", true, false),
    (".changeset/deeper/.hidden.md", true, false),
    // Keys.
    ("certs/server.pem", true, false),
    ("id_rsa", true, false),
    ("config/credentials.json", true, false),
    // Windows shows a folder.
    ("desktop.ini", true, false),
    ("docs/guide.lnk", true, false),
    // No place at all.
    ("", true, false),
];

#[test]
fn a_file_that_acts_by_itself_is_kept_out_and_one_that_is_run_later_is_named() {
    for (relative, kept, later) in TABLE {
        assert_eq!(is_kept_out(relative), *kept, "kept out: {relative}");

        // Of a file that is never changed it says nothing anyone needs.
        if !kept {
            assert_eq!(runs_later(relative), *later, "runs later: {relative}");
        }
    }
}

#[test]
fn no_other_spelling_of_a_kept_name_gets_past_it() {
    for (relative, kept, _) in TABLE {
        let backslashes = relative.replace('/', "\\");

        assert_eq!(is_kept_out(&relative.to_uppercase()), *kept, "{relative}");
        assert_eq!(is_kept_out(&backslashes), *kept, "{backslashes}");
    }

    for spelled in [
        // `ſ` is `s` and the Kelvin sign is `k`, on a volume that folds and under NFC.
        ".hu\u{17f}ky/pre-commit",
        "pnpm-wor\u{212a}space.yaml",
        "PATCHE\u{17f}/a.patch",
        "ma\u{212a}e/../AGENTS.md",
    ] {
        assert!(is_kept_out(spelled), "{spelled}");
    }
}

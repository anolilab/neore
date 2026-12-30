import { defineConfig } from "@visulima/vis/config";

// Workspace task defaults, hand-merged from the former nx.json.
// Per-project configuration lives in each project's project.json
// (sourceRoot, tags, implicitDependencies, targets).
//
// NOTE: `dependsOn` takes *target* names ("^build", "test", …).
// File/named-input patterns belong in `inputs`. vis silently ignores
// unknown `dependsOn` entries, so mixing the two disables input
// tracking without any error — keep them strictly separate.

export default defineConfig({
    // A file outside every project marks `root` affected, and that rebuilds and retests every package
    // downstream of it. The listed files are ignored for that. The workflows among them are checked by
    // actionlint and zizmor, and the tests do not read them. `test.yml` and the local actions it uses stay
    // visible, because editing them changes what the Test and Rust jobs execute. So does `windows-nul-signed.yml`:
    // `apps/desktop/src/windows-nul-signed-workflow.test.ts` reads its text.
    affectedIgnore: [
        ".github/workflows/!(test|windows-nul-signed).{yml,yaml}",
        ".github/ISSUE_TEMPLATE/**",
        ".github/assets/**",
        ".github/*.{md,json5,td}",
        ".github/CODEOWNERS",
    ],
    // Releases: every workspace package moves together under one version and one
    // `v<version>` tag, which is what `deploy.yml` matches. Versions come from
    // conventional commits (`vis release ci release --generate`). Merging the
    // release PR publishes, so a push to `main` alone never tags or deploys.
    // `vis release` is flagged unstable (RFC §21.2), hence the acknowledgement.
    release: {
        acknowledgeUnstable: true,
        channels: {
            main: { mode: "version-pr", tag: "latest" },
        },
        defaultManaged: true,
        fixed: [
            {
                name: "neore",
                packages: [
                    "neore",
                    "@neore/ai",
                    "@neore/backend",
                    "@neore/browser-extension",
                    "@neore/chat-ui",
                    "@neore/cli",
                    "@neore/service-sdk",
                    "@neore/ui",
                    "@neore/web",
                    "browser-renderer",
                    "document-jobs",
                    "document-parser",
                    "embeddings",
                    "llm-gateway",
                    "nsfw-checker",
                    "preview-relay",
                ],
                syncGitTag: true,
                tagPattern: "v{version}",
            },
        ],
        privatePackages: { tag: true, version: true },
        releaseTagPattern: "v{version}",
        // The title becomes the squash commit, and the required "Semantic Pull Request"
        // check rejects the default ("🚀 Versioned release") as not conventional.
        versionPr: { title: "chore(release): version packages" },
        workspaceChangelog: { file: "CHANGELOG.md" },
    },
    // Guards the dependency graph. A violation FAILS `vis run` (exit 1);
    // `--skip-constraints` bypasses it. The rules below describe the graph as it
    // actually is today, so adding one is a deliberate act, not an accident.
    //
    // The rule that earns its keep is `library: ["library"]` — a package reaching
    // back into an app or a service is the failure that rots a monorepo quietly,
    // and nothing else in the toolchain catches it.
    //
    // `enforceApplicationBoundary` is off on purpose. It forbids depending on ANY
    // deployment target, but `web` and `browser-extension` legitimately import
    // `@neore/backend`'s generated API surface (`api`, `dataModel`) — 42 value
    // imports and 76 type-only ones. That edge is the architecture. The narrower
    // `allowedDependencyTypes` below still bans everything else.
    // TODO: task caching is per-target only (`cache: true` below) and stays on
    // this machine. vis also ships a remote cache — `--cache-backend http`
    // (Turborepo-compatible) or `reapi` — and a `vis cache` family for
    // inspecting it. CI wires up neither, so every run rebuilds from scratch.
    // Note that .github/workflows/lint.yml calls a reusable workflow from
    // anolilab/workflows, so enabling this means passing inputs there rather
    // than adding a step here.

    constraints: {
        typeBoundaries: {
            allowedDependencyTypes: {
                application: ["library", "service"],
                library: ["library"],
                service: ["library"],
                tool: ["library"],
            },
            enforceApplicationBoundary: false,
        },
    },

    // Replaces secretlint. `vis secrets` carries a bundled gitleaks-compatible
    // ruleset, scans git history (`--history`), and emits SARIF — none of which
    // the old setup had, and it needs no config file of its own.
    //
    // `kingfisher.cypress.2` is Cypress's `projectId` config key. This repo has no
    // Cypress, but it does have a projects feature, so the rule fired on every
    // `projectId:` in the tree — 93 of 118 findings, all noise.
    secrets: {
        baseline: ".secrets-baseline.json",
        // The 26 baselined findings are all false positives in e2e fixtures,
        // generated code and a docs example.
        //
        // `redact` masks values in scan output. It does NOT reach `--init`: the
        // baseline was written with `vis secrets --init --redact`, and any
        // refresh needs that flag again or it re-commits the values in clear.
        redact: true,
        rules: {
            // `kingfisher.azureopenai.host.1` matches an Azure OpenAI resource
            // HOSTNAME (`<name>.openai.azure.com`), which is not a credential. The
            // native-provider feature validates and pins those hosts, so its code
            // and tests name them on purpose; the key itself is never in source.
            exclude: ["kingfisher.cypress.2", "kingfisher.azureopenai.host.1"],
        },
        walk: {
            // `_generated/` is machine-written from `backend/lunora/**`, which IS
            // scanned — so nothing reaches it that was not already checked at its
            // source. It is excluded because the baseline anchors findings to line
            // numbers, and every codegen run shifts them: a Lunora upgrade grew
            // functions.ts and three already-baselined false positives
            // (`createApiKey`/`listApiKeys`/`revokeApiKey` in the function
            // registry) came back as NEW, blocking an unrelated commit.
            //
            // Needs the `**` form. The docs say directory markers are supported,
            // but a bare `backend/lunora/_generated/` matches nothing here.
            //
            // The lingui catalogs are excluded for the same reason: they are
            // extracted from `apps/web/src/**`, which IS scanned, and every
            // `lingui extract` renumbers them — `msgid "One-time password"`
            // tripped the generic-password rule and would re-surface on each run.
            // The baseline lists the findings already accepted, so scanning it
            // reports those same findings again on every commit.
            excludePatterns: ["backend/lunora/_generated/**", "apps/web/src/locales/**", ".secrets-baseline.json"],
        },
    },

    // Replaces lint-staged. The old `@anolilab/lint-staged-config` dep exported a
    // `defineConfig` builder that this repo never called and shipped no
    // `.lintstagedrc`, so nothing ran on commit — this is the first staged config
    // the repo has actually had.
    //
    // eslint is deliberately NOT here. It is red repo-wide (8.8k problems across
    // 11 projects), so wiring it to pre-commit would block every commit until
    // that debt is paid. Add it once `pnpm lint:eslint` is green.
    staged: {
        // The same formatters as `pnpm lint:oxfmt`: oxfmt for code, data, CSS and HTML, Prettier
        // for Markdown. Both read the root .gitignore and .prettierignore, so an ignored file
        // that is staged is left alone. Prettier fails on a symlink named on its command line, such as
        // a `CLAUDE.md` -> `AGENTS.md` link; `--no-error-on-unmatched-pattern` makes it skip the link
        // and format the real files.
        "*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,json5,yml,yaml,css,html}": "pnpm exec oxfmt --no-error-on-unmatched-pattern",
        "*.{md,mdx}": "pnpm exec prettier --config=.prettierrc.cjs --write --no-error-on-unmatched-pattern",
        // CI checks the key order of every package.json (`lint.yml`, "Types").
        "**/package.json": "sort-package-json",
    },

    security: {
        allowBuilds: {
            // "esbuild": true,
        },
    },

    namedInputs: {
        default: ["sharedGlobals", "{projectRoot}/**/*", "!{projectRoot}/**/*.md"],
        sharedGlobals: ["{workspaceRoot}/.nvmrc", "{workspaceRoot}/package.json", "{workspaceRoot}/tsconfig.base.json"],
        production: [
            "default",
            "!{projectRoot}/eslint.config.mjs",
            "!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)",
            "!{projectRoot}/tsconfig.spec.json",
            "!{projectRoot}/src/test-setup.[jt]s",
        ],
    },

    tasks: {
        build: {
            dependsOn: ["^build"],
            inputs: ["production", "^production"],
            cache: true,
        },
        "build:prod": {
            dependsOn: ["^build:prod"],
            inputs: ["production", "^production"],
            cache: true,
        },
        "lint:eslint": {
            inputs: ["default", "{workspaceRoot}/eslint.config.mjs"],
            cache: true,
        },
        "lint:eslint:fix": {
            inputs: ["default", "{workspaceRoot}/eslint.config.mjs"],
            cache: false,
        },
        "lint:package-json": {
            inputs: ["default"],
            cache: true,
        },
        "lint:types": {
            // Type-checking a consumer needs its dependencies' emitted .d.ts files.
            dependsOn: ["^build"],
            inputs: ["default", "^production"],
            cache: true,
        },
        "lint:types:fast": {
            // The pre-push check: `tsrs`, a Rust port of the compiler with TS 7.1
            // semantics, about ten times faster than `lint:types`, which stays the
            // CI gate. It depends on what it reads, not on `^build`, which would
            // also build the backend Worker and the N-API addon: the two packages
            // that export only a built `dist`, and the backend's generated API for
            // the apps that import it. `^lint:types:fast` puts each workspace
            // dependency's check (and so its source) into this task's cache key:
            // vis does not hash `^production` files, so without it a change in
            // `@neore/chat-ui` alone restored `@neore/web`'s old result.
            dependsOn: [{ projects: ["@neore/ai", "@neore/service-sdk"], target: "build" }, "^codegen", "^lint:types:fast"],
            // The lockfile pins the compiler: a `tsrs` bump must not reuse old results.
            inputs: ["default", "^production", "{workspaceRoot}/pnpm-lock.yaml"],
            cache: true,
        },
        test: {
            inputs: [
                "default",
                "^production",
                "{projectRoot}/vite.config.ts",
                "{projectRoot}/vitest.config.ts",
                // Which files a shard runs: the split, the timings it is made from, and the shard itself.
                "{workspaceRoot}/scripts/vitest/time-sharding.ts",
                "{workspaceRoot}/scripts/vitest/local-limits.ts",
                "{workspaceRoot}/scripts/vitest/timings/*.json",
                // The desktop's eval tests run the fixtures and check scripts of the coding eval set, which sit outside every project.
                "{workspaceRoot}/evals/coding/**/*",
                // The cases a TypeScript rule shares with its twin in the Rust core.
                "{workspaceRoot}/packages/device-core/tests/common/*.json",
                // The limits the desktop's dictation shares with its second speech helper (`helper.limits.test.ts`).
                "{workspaceRoot}/packages/dictation-tinyasr/src/*.rs",
                "{workspaceRoot}/packages/dictation-tinyasr/upstream.json",
                { env: "VITEST_SHARD" },
                { env: "VITEST_RECORD_TIMINGS" },
            ],
            cache: true,
        },
        "test:coverage": {
            inputs: [
                "default",
                "^production",
                "{projectRoot}/vite.config.ts",
                "{projectRoot}/vitest.config.ts",
                // Which files a shard runs: the split, the timings it is made from, and the shard itself.
                "{workspaceRoot}/scripts/vitest/time-sharding.ts",
                "{workspaceRoot}/scripts/vitest/local-limits.ts",
                "{workspaceRoot}/scripts/vitest/timings/*.json",
                // The desktop's eval tests run the fixtures and check scripts of the coding eval set, which sit outside every project.
                "{workspaceRoot}/evals/coding/**/*",
                // The cases a TypeScript rule shares with its twin in the Rust core.
                "{workspaceRoot}/packages/device-core/tests/common/*.json",
                // The limits the desktop's dictation shares with its second speech helper (`helper.limits.test.ts`).
                "{workspaceRoot}/packages/dictation-tinyasr/src/*.rs",
                "{workspaceRoot}/packages/dictation-tinyasr/upstream.json",
                { env: "VITEST_SHARD" },
                { env: "VITEST_RECORD_TIMINGS" },
            ],
            cache: true,
        },
        // Every story of the project, in Chromium, once per mode (`apps/web/vitest.storybook.config.ts`).
        // Not cached: `^production` does not hash the `.storybook/` directory, the Vitest config or the stories
        // of `packages/ui` and `packages/chat-ui`, so a cached pass could outlive the change it was run for.
        // Packages are built by the caller (`pnpm build:packages`): `^build` would also build the backend Worker.
        "test:storybook": {
            inputs: ["default", "^production"],
            cache: false,
        },
        "build-storybook": {
            dependsOn: ["^build", "^build-storybook"],
            inputs: [
                "default",
                "^production",
                "{workspaceRoot}/.storybook/**/*",
                "{projectRoot}/.storybook/**/*",
                "{projectRoot}/tsconfig.json",
                "{projectRoot}/tsconfig.storybook.json",
            ],
            cache: true,
        },
        dev: {
            persistent: true,
            cache: false,
        },
    },
});

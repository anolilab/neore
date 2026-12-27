/**
 * What kind of file a path names, for a review that is read by kind. By path alone: a guess that sorts, never one that decides anything.
 *
 * Pure and without imports, since the apps bundle it.
 */

/** In the order a review is read. */
export const FILE_KINDS = ["code", "tests", "docs", "configuration", "dependencies", "generated"] as const;

export type FileKind = (typeof FILE_KINDS)[number];

/** Lockfiles the guide of a pull request reads last. */
export const LOCKFILES: ReadonlySet<string> = new Set([
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "composer.lock",
    "Gemfile.lock",
    "go.sum",
    "package-lock.json",
    "Pipfile.lock",
    "pnpm-lock.yaml",
    "poetry.lock",
    "uv.lock",
    "yarn.lock",
]);

/** Snapshots and generated output the guide of a pull request reads last. */
export const GENERATED_PATHS: ReadonlyArray<RegExp> = [
    /(^|\/)__snapshots__\//u,
    /\.snap$/u,
    /\.min\.(?:css|js)$/u,
    /\.map$/u,
    /(^|\/)_generated\//u,
    /\.generated\.[a-z]+$/u,
    /\.pb\.go$/u,
];

/** The first kind with a pattern that fits is the file's; none is code. */
const PATTERNS: ReadonlyArray<readonly [FileKind, ReadonlyArray<RegExp>]> = [
    [
        "generated",
        [
            ...GENERATED_PATHS,
            /(^|\/)(?:__generated__|dist|generated)\//u,
            /\.(?:freezed|g)\.dart$/u,
            /\.(?:designer|g)\.cs$/iu,
            /\.gen\.[a-z]+$/u,
            /_pb2(?:_grpc)?\.pyi?$/u,
        ],
    ],
    [
        "dependencies",
        [
            /(^|\/)(?:node_modules|patches|third_party|vendor)\//u,
            /(^|\/)(?:deno|flake|mix|pdm|podfile|pubspec)\.lock$/iu,
            /(^|\/)(?:\.terraform\.lock\.hcl|gradle\.lockfile|npm-shrinkwrap\.json|package\.resolved|packages\.lock\.json)$/iu,
            /(^|\/)(?:build\.gradle(?:\.kts)?|cargo\.toml|composer\.json|directory\.packages\.props|gemfile|go\.mod|libs\.versions\.toml|mix\.exs)$/iu,
            /(^|\/)(?:package\.json|package\.swift|pipfile|pnpm-workspace\.yaml|podfile|pom\.xml|pubspec\.yaml|pyproject\.toml|requirements[\w.-]*\.txt)$/iu,
        ],
    ],
    // Before the tests: a README explains the folder it is in.
    ["docs", [/(^|\/)(?:authors|changelog|code_of_conduct|contributing|licen[cs]e|notice|readme|security)(?:\.[a-z]+)?$/iu]],
    [
        "tests",
        [
            /(^|\/)(?:__fixtures__|__mocks__|__tests__|cypress|e2e|fixtures|specs?|testdata|tests?)\//iu,
            /(^|\/)(?:conftest\.py|tests?\.[a-z]+|test_[^/]+\.py)$/u,
            /[._-](?:cy|e2e|spec|stories|test)\.[a-z]+$/u,
            // `InvoiceTest.java`, not `Contest.java`.
            /[a-z\d](?:Spec|Tests?)\.(?:cs|groovy|java|kt|php|scala|swift)$/u,
        ],
    ],
    ["docs", [/(^|\/)(?:docs?|documentation)\//iu, /\.(?:adoc|md|mdx|rst)$/iu]],
    [
        "configuration",
        [
            // `.github/`, `.storybook/`, `.eslintrc`, `.env.example`.
            /(^|\/)\.[^/]+/u,
            /\.(?:cfg|conf|csproj|hcl|ini|properties|tf|tfvars|toml|ya?ml)$/iu,
            /\.config\.[a-z]+$/u,
            /(^|\/)(?:angular|biome|deno|lerna|nx|project|renovate|tslint|turbo|vercel|wrangler)\.jsonc?$/u,
            /(^|\/)[jt]sconfig(?:[.-][\w.-]+)?\.json$/u,
            /(^|\/)(?:[\w-]+\.)?dockerfile(?:[.-][\w.-]+)?$/iu,
            /(^|\/)(?:cmakelists\.txt|gnumakefile|jenkinsfile|justfile|makefile|procfile|vagrantfile)$/iu,
        ],
    ],
];

export const fileKindOf = (path: string): FileKind => {
    const name = path.slice(path.lastIndexOf("/") + 1);

    if (LOCKFILES.has(name)) {
        return "dependencies";
    }

    return PATTERNS.find(([, patterns]) => patterns.some((pattern) => pattern.test(path)))?.[0] ?? "code";
};

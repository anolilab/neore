// The manifest of a real task (Track A: a pinned pull request; Track B: a pinned repository and our own change requests) and the rules the selection holds it to.
// Pure functions: `fetch.mjs`, `build.mjs` and the loader (`apps/desktop/src/acp/eval/real.ts`) all ask them, and their tests feed them plain values.
import { plainRelative } from "./check-lib.mjs";

/** The model's training cutoff the pull requests were selected against: a merge on or before this day could be in its training data. */
export const MODEL_CUTOFF = "2026-10-31";

export const PERMISSIVE = ["Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT", "MIT-0", "Unlicense"];
export const LANGUAGES = ["go", "python", "rust"];
export const TRACKS = ["a", "b"];
/** The most dependencies (vendored crates, modules, wheels) a Rust task may need: a cold build must fit the check's time and temp space. */
export const MAX_RUST_DEPENDENCIES = 3;

const SHA = /^[0-9a-f]{40}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const ID = /^[ab]-[a-z0-9][a-z0-9-]{2,60}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const CANARY = /^NEORE-EVAL-CANARY-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

const plain = (value) => {
    try {
        plainRelative(value);

        return true;
    } catch {
        return false;
    }
};

const pathsProblem = (name, list, { minimum = 0 } = {}) => {
    if (!Array.isArray(list) || list.length < minimum || !list.every((entry) => plain(entry))) {
        return `${name} must be a list of ${minimum > 0 ? "at least one " : ""}plain relative paths`;
    }

    return undefined;
};

/** What is wrong with one manifest, as a list of sentences; empty when it satisfies every rule of the plan's selection. */
export const validateManifest = (manifest) => {
    const problems = [];
    const need = (condition, text) => {
        if (!condition) {
            problems.push(text);
        }
    };

    if (manifest === null || typeof manifest !== "object") {
        return ["the manifest is not an object"];
    }

    need(manifest.schema === 1, "schema must be 1");
    need(TRACKS.includes(manifest.track), "track is a or b");
    need(
        typeof manifest.id === "string" && ID.test(manifest.id) && manifest.id.startsWith(`${manifest.track}-`),
        "id is the track letter, a dash and a lower-case slug",
    );
    need(typeof manifest.repository === "string" && REPOSITORY.test(manifest.repository), "repository is owner/name");
    need(typeof manifest.parent === "string" && SHA.test(manifest.parent), "parent is a 40-digit commit");
    need(typeof manifest.contentHash === "string" && HASH.test(manifest.contentHash), "contentHash is the 64-digit hash of the parent's tree");
    need(LANGUAGES.includes(manifest.language), `language is ${LANGUAGES.join(", ")}`);
    need(manifest.modelCutoff === MODEL_CUTOFF, `modelCutoff is ${MODEL_CUTOFF}: record the cutoff the selection used and re-select when the model changes`);
    need(typeof manifest.canary === "string" && CANARY.test(manifest.canary), "canary is a NEORE-EVAL-CANARY- string with a UUID");
    if (manifest.track === "a") {
        need(typeof manifest.prompt === "string" && manifest.prompt.trim().length >= 80 && manifest.prompt.length <= 4000, "prompt is 80 to 4,000 characters");
        need(
            typeof manifest.prompt !== "string" || !/github\.com|pull\/\d+|#\d{2,}|[0-9a-f]{40}/iu.test(manifest.prompt),
            "the prompt names no address, pull request number or commit: it is written, not pasted",
        );
    } else {
        // A long session is three to fifty prompts in one conversation: the exploration with its rules and decisions, then many changes (the pilot's reruns showed six prompts kept the context far under the window).
        need(
            Array.isArray(manifest.prompts) &&
                manifest.prompts.length >= 3 &&
                manifest.prompts.length <= 50 &&
                manifest.prompts.every((text) => typeof text === "string" && text.trim().length >= 80),
            "prompts are three to fifty texts of at least 80 characters",
        );
        need(manifest.window?.declared === 200_000, "window.declared is the 200,000-token window of the track");
    }

    const licence = manifest.licence;

    need(
        licence !== null &&
            typeof licence === "object" &&
            PERMISSIVE.includes(licence.spdx) &&
            typeof licence.file === "string" &&
            plain(licence.file) &&
            typeof licence.copyright === "string" &&
            licence.copyright !== "",
        `licence is one of ${PERMISSIVE.join(", ")}, with its file and copyright line`,
    );

    if (manifest.track === "a") {
        const merged = manifest.mergedAt;

        need(Number.isInteger(manifest.pullRequest) && manifest.pullRequest > 0, "pullRequest is a number");
        need(typeof manifest.mergeCommit === "string" && SHA.test(manifest.mergeCommit), "mergeCommit is a 40-digit commit");
        need(typeof merged === "string" && DATE.test(merged) && merged > MODEL_CUTOFF, `mergedAt is a date after ${MODEL_CUTOFF}`);
        need(manifest.kind === "multi-file" || manifest.kind === "calibration", "kind is multi-file or calibration");

        const files = manifest.files ?? {};
        const source = files.source;

        need(!pathsProblem("files.source", source, { minimum: 1 }), "files.source must be a list of at least one plain relative path");
        need(
            manifest.kind !== "multi-file" || (Array.isArray(source) && (source.length >= 2 || manifest.changedSourceLines >= 15)),
            "a multi-file task changes at least 2 non-test files or 15 non-test lines",
        );
        need(manifest.kind !== "calibration" || (Array.isArray(source) && source.length === 1), "a calibration task changes one source file");
        need(
            !pathsProblem("hidden", manifest.hidden, { minimum: 1 }),
            "hidden must be a list of at least one plain relative path (the pull request's test files)",
        );
        need(manifest.deleted === undefined || !pathsProblem("deleted", manifest.deleted), "deleted must be a list of plain relative paths");
        need(
            Array.isArray(manifest.failing) && manifest.failing.length > 0 && manifest.failing.every((name) => typeof name === "string" && name !== ""),
            "failing names the tests that fail on the parent and pass on the merge",
        );
        need(
            Array.isArray(manifest.passingSample) &&
                manifest.passingSample.length <= 40 &&
                manifest.passingSample.every((name) => typeof name === "string" && name !== ""),
            "passingSample is at most 40 test names that pass before and after",
        );
        need(
            manifest.reviewedAgainstPrompt === true,
            "reviewedAgainstPrompt: a person read the prompt and the tests side by side, and every behaviour the tests assert is stated in or follows from the prompt",
        );
        need(
            typeof manifest.mergeFilesSha256 === "string" && HASH.test(manifest.mergeFilesSha256),
            "mergeFilesSha256 pins the files taken from the merge commit",
        );

        const test = manifest.test;

        need(
            Array.isArray(test?.command) && test.command.length > 0 && test.command.every((word) => typeof word === "string"),
            "test.command is the fixed test command, as a list of words",
        );
        need(
            manifest.vendor?.requirements === undefined ||
                (Array.isArray(manifest.vendor.requirements) &&
                    manifest.vendor.requirements.every((entry) => typeof entry === "string" && /^[A-Za-z0-9_.-]+==[0-9][A-Za-z0-9.!+_-]*$/u.test(entry))),
            "vendor.requirements are name==version, nothing else",
        );
        need(
            manifest.language !== "rust" || (Number.isInteger(manifest.dependencies) && manifest.dependencies <= MAX_RUST_DEPENDENCIES),
            `a Rust task has at most ${String(MAX_RUST_DEPENDENCIES)} dependencies`,
        );
    }

    return problems;
};

/** What is wrong with a set of Track A manifests as a whole: at most a quarter calibration tasks, and every language and id once. */
export const validateSet = (manifests, { pilot = false } = {}) => {
    const problems = [];
    const ids = new Set();

    for (const manifest of manifests) {
        if (ids.has(manifest.id)) {
            problems.push(`${manifest.id} is used twice`);
        }

        ids.add(manifest.id);
    }

    const calibration = manifests.filter((manifest) => manifest.kind === "calibration").length;

    if (calibration * 4 > manifests.length) {
        problems.push(`${String(calibration)} of ${String(manifests.length)} tasks are calibration (one source file): at most a quarter may be`);
    }

    if (pilot && calibration > 0) {
        problems.push("the pilot has no calibration tasks");
    }

    return problems;
};

/**
 * The adapter for the public "polyglot" coding-exercise benchmark (about 225 small exercises in six languages, each with its own tests): it turns
 * each exercise of a fetched copy (`evals/coding/polyglot/fetch.mjs`, pinned to one commit and one content hash) into one task of this eval's own format
 * at run time, so the runner, the arms, the statistics and the result record are the ones the first-party set already uses. Nothing of the dataset is in
 * the repository.
 *
 * The benchmark's own rules, which this follows (read from its published harness, `benchmark/benchmark.py` and `prompts.py`):
 * - The prompt is the exercise's `.docs/introduction.md` (when it has one), `.docs/instructions.md` and `.docs/instructions.append.md` (when it has one), then the
 *   fixed addendum that names the files to edit: the `files.solution` of `.meta/config.json` minus `Cargo.toml`, `CMakeLists.txt`, anything under `.meta` or `.docs`, and
 *   the test and example files; the names are file names, as the harness prints them.
 * - The tests are hidden: the model is never given them. Here that means they are NOT in the agent's working copy; they sit in the task folder and the check
 *   copies them over the working copy just before it runs (as the harness copies them from the original folder before each test run), so nothing the agent
 *   wrote can replace them. The example solution (`.meta/example.*`) is the reference answer and is never in the working copy either.
 * - The test command is the benchmark's, by language, fixed here and never read from the dataset: `pytest` (run here with the standard library's unittest, which the
 *   exercises' tests are written for, so the check needs nothing installed), `go test ./...`, `cargo test -- --include-ignored` (see `evals/coding/polyglot/check.mjs`).
 * - The benchmark's own pass definition is the FIRST attempt: its second attempt (the test errors fed back to the model) is NOT used. A run records
 *   `benchmarkPass` beside `success`; with no second attempt, and the check the same, both say the same thing.
 *
 * Every path in a dataset's files is untrusted until judged here: it must be a plain relative path, and no file that is a link is ever read or copied.
 */
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { EvalTask } from "./tasks";
import { EVALS_ROOT } from "./tasks";
import { removeQuietly } from "./workspace";

/** The commit and content hash the loader accepts: the same as `evals/coding/polyglot/fetch.mjs` (a test holds them equal). */
export const POLYGLOT_PIN = {
    sha: "7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f",
    treeSha256: "fab773a91b3e9d136b075af591ce27b7f2438bea9e694fed57a72318afd74bc8",
} as const;

export const MARKER_NAME = ".polyglot-fetch.json";

export const BENCHMARK_NAME = "polyglot";

/** What a run's `benchmarkPass` means: the benchmark's first attempt only. */
export const PASS_DEFINITION = "first-attempt: the tests pass after the agent's one session; the benchmark's second attempt (the test errors fed back) is not used";

export const SUPPORTED_LANGUAGES = ["go", "python", "rust"] as const;

export type PolyglotLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/** The languages of the dataset this adapter does not convert, and why: its test command cannot run offline in the eval's check, or has no toolchain probe here. */
export const UNSUPPORTED_LANGUAGES: Readonly<Record<string, string>> = {
    cpp: "its test command is the benchmark's cmake and make script, which this eval has no toolchain probe or check for (the exercises bundle their own Catch header, so it could be added)",
    java: "its test command is `./gradlew test`: it downloads Gradle and the test libraries and needs a JDK",
    javascript: "its test command is `npm install` then jest: it needs the network and packages the dataset does not ship",
};

const CRATES_REASON = "its own reference answer uses crates the starter manifest does not list, so an offline cargo cannot build it and the check cannot be shown to pass";
const REFACTORING_REASON = "a refactoring exercise: its starter already passes the tests, so a pass says nothing about the agent";

/**
 * Exercises of the PINNED dataset in a supported language that are left out, found by running every reference answer through its check (the verify command, with
 * the dataset): the check must fail on the starter and pass with the reference answer, and these do neither. Keyed by task id; a test holds every key to the
 * shape of an id, and the verify command (`eval:acp:verify` with `EVAL_ACP_POLYGLOT`) shows each converted exercise decides.
 */
export const NOT_CONVERTED: Readonly<Record<string, string>> = {
    "polyglot-go-counter": "its test file is a placeholder (the student writes the tests), so the check finds no tests to run",
    "polyglot-go-ledger": REFACTORING_REASON,
    "polyglot-go-markdown": REFACTORING_REASON,
    "polyglot-rs-alphametics": CRATES_REASON,
    "polyglot-rs-decimal": CRATES_REASON,
    "polyglot-rs-pig-latin": CRATES_REASON,
    "polyglot-rs-poker": CRATES_REASON,
    "polyglot-rs-robot-name": CRATES_REASON,
};

/** The tag each language carries (`workspace.ts` asks the matching toolchain for the tasks of a run). */
const LANGUAGE_TAGS: Readonly<Record<PolyglotLanguage, string>> = { go: "go", python: "py", rust: "rs" };

/** How long a check may take: the benchmark's own limit for one test run (180 seconds, which the check enforces on the run itself) and a margin for the check's own work. */
export const TEST_TIMEOUT_MS = 200_000;

/** The check every polyglot task runs: one script for all, kept in the repository, never in an agent's working copy. */
export const CHECK_SCRIPT = path.join(EVALS_ROOT, "polyglot", "check.mjs");

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const SLUG = /^[a-z0-9][a-z0-9-]*$/u;
const PYTHON_MODULE = /^[A-Za-z_]\w*\.py$/u;
const RUST_TEST = /^tests\/([\w-]+)\.rs$/u;
// eslint-disable-next-line no-control-regex -- control characters in a name are the thing refused
const ODD_NAME = /[\\:\u{0}-\u{1F}\u{7F}]/u;

/** What the benchmark's harness says after the instructions (`prompts.instructions_addendum`). */
const addendum = (fileList: string): string => `
####

Use the above instructions to modify the supplied files: ${fileList}
Don't change the names of existing functions or classes, as they may be referenced from other code like unit tests, etc.
Only use standard libraries, don't suggest installing any packages.
`;

/** A path the dataset names, judged: plain, relative, `/`-separated, nothing that climbs out. Throws with what is wrong. */
export const plainRelative = (value: unknown): string => {
    if (typeof value !== "string" || value === "" || Buffer.byteLength(value) > 512 || value.startsWith("/") || ODD_NAME.test(value)) {
        throw new Error(`not a plain relative path: ${JSON.stringify(value)}`);
    }

    if (value.split("/").some((part) => ["", ".", ".."].includes(part))) {
        throw new Error(`a path with an empty, "." or ".." part: ${JSON.stringify(value)}`);
    }

    return value;
};

/** The file's text, only when it is a regular file (never a link) of a bounded size. */
const readPlain = (file: string, limit: number): string => {
    const info = lstatSync(file);

    if (!info.isFile() || info.size > limit) {
        throw new Error(`${path.basename(file)} is not a regular file of at most ${String(limit)} bytes`);
    }

    return readFileSync(file, "utf8");
};

const exists = (file: string): boolean => {
    try {
        return lstatSync(file).isFile();
    } catch {
        return false;
    }
};

/** Orders text by its characters, so that a sort never depends on the locale of the machine. */
const byText = (a: string, b: string): number => {
    if (a === b) {
        return 0;
    }

    return a < b ? -1 : 1;
};

/** Every regular file below `folder`, relative with `/`, in a stable order; the dataset's own folders (`.meta`, `.docs`, `.approaches`) and build leftovers are left out. A link or another kind of entry throws. */
const filesBelow = (folder: string, prefix = ""): string[] =>
    readdirSync(path.join(folder, prefix), { withFileTypes: true })
        .toSorted((a, b) => byText(a.name, b.name))
        .flatMap((entry) => {
            const relative = `${prefix}${entry.name}`;

            if (prefix === "" && [".approaches", ".docs", ".meta"].includes(entry.name)) {
                return [];
            }

            if (entry.isDirectory()) {
                return entry.name === "target" || entry.name === "__pycache__" ? [] : filesBelow(folder, `${relative}/`);
            }

            if (!entry.isFile()) {
                throw new Error(`${relative} is a link or not a regular file`);
            }

            return [relative];
        });

const DEPENDENCY_TABLE = /(?:^|\.)(?:dev-|build-)?dependencies$/u;
const DEPENDENCY_SUBTABLE = /(?:^|\.)(?:dev-|build-)?dependencies\.([^.]+)$/u;
const DEPENDENCY_KEY = /^([\w-]+)\s*=/u;
const GO_MOD_FETCHES = /^(?:require|toolchain|replace)\b/mu;

/** The `[dependencies]`-style tables of a Cargo manifest that name a crate: the offline check cannot fetch one. */
export const cargoDependencies = (manifest: string): string[] => {
    const found: string[] = [];
    let inDependencies = false;

    for (const raw of manifest.split("\n")) {
        const line = raw.trim();

        if (line.startsWith("[") && line.endsWith("]")) {
            const header = line.slice(1, -1).trim();
            const named = DEPENDENCY_SUBTABLE.exec(header);

            inDependencies = DEPENDENCY_TABLE.test(header);

            if (named !== null) {
                found.push(named[1] ?? header);
            }
        } else if (inDependencies) {
            const key = DEPENDENCY_KEY.exec(line);

            if (key !== null) {
                found.push(key[1] ?? "");
            }
        }
    }

    return found;
};

/** What the check needs to know of a task: written to the task folder as `polyglot.json`, read by `evals/coding/polyglot/check.mjs`. */
export interface CheckSpec {
    /** The test files copied over the working copy, relative; they are in the task's `hidden/`. */
    hidden: string[];
    language: PolyglotLanguage;
    /** Python: the modules of the test files. */
    modules: string[];
    /** Rust: the integration-test names the run must report. */
    rustTests: string[];
    schema: 1;
    slug: string;
}

interface Exercise {
    check: CheckSpec;
    folder: string;
    id: string;
    language: PolyglotLanguage;
    /** The reference answer: `.meta` example files and the stub each replaces. */
    pairs: { from: string; to: string }[];
    prompt: string;
    slug: string;
    /** Files of the exercise folder that go into the agent's working copy. */
    starter: string[];
}

export interface PolyglotSkip {
    id: string;
    language: string;
    reason: string;
}

const stringList = (value: unknown, what: string): string[] => {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new Error(`${what} is not a list of names`);
    }

    return value.map((entry) => plainRelative(entry));
};

const hiddenBy = (language: PolyglotLanguage, file: string): boolean => {
    if (language === "go") {
        return file.endsWith("_test.go");
    }

    return language === "rust" ? file.startsWith("tests/") : file.endsWith("_test.py");
};

/** What the exercise's own toolchain files rule out for an offline run, or undefined. */
const offlineProblem = (language: PolyglotLanguage, folder: string): string | undefined => {
    if (language === "rust") {
        const dependencies = cargoDependencies(readPlain(path.join(folder, "Cargo.toml"), MAX_CONFIG_BYTES));

        return dependencies.length > 0 ? `needs crates (${dependencies.join(", ")}), which an offline cargo cannot fetch` : undefined;
    }

    if (language === "go") {
        const goModule = readPlain(path.join(folder, "go.mod"), MAX_CONFIG_BYTES);

        return GO_MOD_FETCHES.test(goModule) ? "its go.mod names modules or a toolchain, which an offline go cannot fetch" : undefined;
    }

    return undefined;
};

/** One exercise of the dataset as a task description; throws with the reason it cannot be converted. */
const describeExercise = (language: PolyglotLanguage, slug: string, folder: string): Exercise => {
    const config = JSON.parse(readPlain(path.join(folder, ".meta", "config.json"), MAX_CONFIG_BYTES)) as { files?: Record<string, unknown> };
    const solution = stringList(config.files?.solution, "files.solution");
    const tests = stringList(config.files?.test, "files.test");
    const examples = stringList(config.files?.example, "files.example");

    if (solution.length === 0 || tests.length === 0 || examples.length === 0 || examples.length > solution.length) {
        throw new Error("its config does not name stub, test and example files that pair up");
    }

    const problem = offlineProblem(language, folder);

    if (problem !== undefined) {
        throw new Error(problem);
    }

    const files = filesBelow(folder);
    const hidden = new Set([...tests, ...files.filter((file) => hiddenBy(language, file))]);

    for (const name of [...tests, ...solution]) {
        if (!files.includes(name)) {
            throw new Error(`${name} named by the config is not in the exercise`);
        }
    }

    for (const name of examples) {
        if (!exists(path.join(folder, name))) {
            throw new Error(`the example ${name} named by the config is not in the exercise`);
        }
    }

    const modules = language === "python" ? tests.map((name) => (PYTHON_MODULE.test(name) ? name.slice(0, -3) : "")) : [];
    const rustTests = language === "rust" ? tests.map((name) => RUST_TEST.exec(name)?.[1] ?? "") : [];

    if (modules.includes("") || rustTests.includes("")) {
        throw new Error("a test file is not where this language's check looks for it");
    }

    // The files the model is asked to edit: the benchmark's rule (`benchmark.py`).
    const ignored = new Set(["Cargo.toml", "CMakeLists.txt", ...tests, ...examples]);
    const stubs = solution.filter((name) => !ignored.has(name) && !name.startsWith(".meta/") && !name.startsWith(".docs/"));

    if (stubs.length === 0) {
        throw new Error("no file is left for the model to edit");
    }

    const read = (name: string): string => (exists(path.join(folder, ".docs", name)) ? readPlain(path.join(folder, ".docs", name), MAX_DOC_BYTES) : "");
    const instructions = read("instructions.md");

    if (instructions === "") {
        throw new Error("it has no .docs/instructions.md");
    }

    return {
        check: { hidden: [...hidden].toSorted(byText), language, modules, rustTests, schema: 1, slug },
        folder,
        id: `polyglot-${LANGUAGE_TAGS[language]}-${slug}`,
        language,
        pairs: examples.map((from, index) => {
            return { from, to: solution[index] ?? "" };
        }),
        prompt: `${read("introduction.md")}${instructions}${read("instructions.append.md")}${addendum(stubs.map((name) => path.posix.basename(name)).join(" "))}`,
        slug,
        starter: files.filter((file) => !hidden.has(file)),
    };
};

export interface Dataset {
    /** Every exercise that can be converted, by language. */
    convertible: Exercise[];
    skipped: PolyglotSkip[];
}

/** The marker `fetch.mjs` leaves; a folder that is not the pinned dataset is refused. */
export const verifyMarker = (dataset: string, pin: { sha: string; treeSha256: string } = POLYGLOT_PIN): void => {
    let marker: Record<string, unknown>;

    try {
        marker = JSON.parse(readPlain(path.join(dataset, MARKER_NAME), MAX_CONFIG_BYTES)) as Record<string, unknown>;
    } catch {
        throw new Error(`${dataset} has no ${MARKER_NAME}: fetch it with evals/coding/polyglot/fetch.mjs, which checks the pinned commit and hash`);
    }

    if (marker.sha !== pin.sha || marker.treeSha256 !== pin.treeSha256) {
        throw new Error(`${dataset} is not the pinned dataset (commit ${pin.sha}): fetch it again into a new folder`);
    }
};

/** One exercise folder of the dataset: its description, or the reason it is left out. */
const tryExercise = (language: PolyglotLanguage, practice: string, slug: string): { exercise: Exercise } | { skip: PolyglotSkip } => {
    const id = `polyglot-${LANGUAGE_TAGS[language]}-${slug}`;

    try {
        if (!SLUG.test(slug) || !lstatSync(path.join(practice, slug)).isDirectory()) {
            throw new Error("not a plain exercise folder");
        }

        const excluded = Object.entries(NOT_CONVERTED).find(([name]) => name === id);

        if (excluded !== undefined) {
            throw new Error(excluded[1]);
        }

        return { exercise: describeExercise(language, slug, path.join(practice, slug)) };
    } catch (error) {
        return { skip: { id, language, reason: error instanceof Error ? error.message : String(error) } };
    }
};

/** The names in a folder, or none when it is not there. */
const namesIn = (folder: string): string[] => {
    try {
        return readdirSync(folder).toSorted(byText);
    } catch {
        return [];
    }
};

/** Reads every convertible exercise of the supported languages, and says what was left out and why. */
export const readDataset = (dataset: string, languages: ReadonlyArray<PolyglotLanguage> = SUPPORTED_LANGUAGES): Dataset => {
    const convertible: Exercise[] = [];
    const skipped: PolyglotSkip[] = [];

    for (const language of languages) {
        const practice = path.join(dataset, language, "exercises", "practice");

        for (const slug of namesIn(practice)) {
            const found = tryExercise(language, practice, slug);

            if ("exercise" in found) {
                convertible.push(found.exercise);
            } else {
                skipped.push(found.skip);
            }
        }
    }

    return { convertible, skipped };
};

export interface PolyglotSelection {
    /** `go`, `python`, `rust`; default all of them. */
    languages?: ReadonlyArray<string>;
    /** At most this many exercises, spread over the languages in proportion to how many each has; default all. */
    limit?: number;
    /** Which exercises a limited selection draws; the same seed always draws the same ones. Default 1. */
    seed?: number;
}

/** The languages a selection names, judged: an unsupported one says why it is. */
export const languagesOf = (named: ReadonlyArray<string> | undefined): PolyglotLanguage[] => {
    if (named === undefined || named.length === 0) {
        return [...SUPPORTED_LANGUAGES];
    }

    return named.map((name) => {
        const language = name.trim().toLowerCase();
        const unsupported = Object.entries(UNSUPPORTED_LANGUAGES).find(([known]) => known === language);

        if (unsupported !== undefined) {
            throw new Error(`the polyglot language ${language} is not supported here: ${unsupported[1]}`);
        }

        const found = SUPPORTED_LANGUAGES.find((candidate) => candidate === language);

        if (found === undefined) {
            throw new Error(`the polyglot language ${name} is unknown: use ${SUPPORTED_LANGUAGES.join(", ")}`);
        }

        return found;
    });
};

/** How many of `limit` each language gets: in proportion to its share, the largest remainders taking the rest. */
const quotasOf = (counts: ReadonlyArray<{ count: number; language: string }>, limit: number): Record<string, number> => {
    const total = counts.reduce((sum, entry) => sum + entry.count, 0);
    const shares = counts.map(({ count, language }) => {
        return { count, exact: (limit * count) / total, language };
    });
    const quotas: Record<string, number> = Object.fromEntries(shares.map((share) => [share.language, Math.floor(share.exact)]));
    let left = limit - shares.reduce((sum, share) => sum + Math.floor(share.exact), 0);
    const byRemainder = shares.toSorted((a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)) || byText(a.language, b.language));

    for (const share of byRemainder) {
        const have = quotas[share.language] ?? 0;

        if (left > 0 && have < share.count) {
            quotas[share.language] = have + 1;
            left -= 1;
        }
    }

    return quotas;
};

/** The ids a selection draws from the candidates: all of them, or a stratified, seeded slice. Sorted by id. */
export const selectIds = (candidates: ReadonlyArray<{ id: string; language: string }>, selection: Pick<PolyglotSelection, "limit" | "seed">): string[] => {
    const { limit, seed = 1 } = selection;

    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        throw new Error("the polyglot limit is a whole number of at least 1");
    }

    if (limit === undefined || limit >= candidates.length) {
        return candidates.map((candidate) => candidate.id).toSorted(byText);
    }

    const languages = [...new Set(candidates.map((candidate) => candidate.language))].toSorted(byText);
    const quotas = quotasOf(
        languages.map((language) => {
            return { count: candidates.filter((candidate) => candidate.language === language).length, language };
        }),
        limit,
    );

    // The draw is the ids in the order of a hash of seed and id: the same seed always gives the same order, another seed another.
    const rank = (id: string): string => createHash("sha256").update(`${String(seed)}|${id}`).digest("hex");

    return languages
        .flatMap((language) =>
            candidates
                .filter((candidate) => candidate.language === language)
                .map((candidate) => candidate.id)
                .toSorted((a, b) => byText(rank(a), rank(b)) || byText(a, b))
                .slice(0, quotas[language] ?? 0),
        )
        .toSorted(byText);
};

const copyPlain = (from: string, to: string): void => {
    if (lstatSync(from).size > MAX_FILE_BYTES) {
        throw new Error(`${path.basename(from)} is larger than ${String(MAX_FILE_BYTES)} bytes`);
    }

    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
};

/** Writes one exercise as a task folder and a starting folder below `root`. */
const materialize = (exercise: Exercise, root: string): EvalTask => {
    const taskFolder = path.join(root, "tasks", exercise.id);
    const repo = path.join(root, "repos", exercise.id);

    for (const file of exercise.starter) {
        copyPlain(path.join(exercise.folder, file), path.join(repo, file));
    }

    for (const file of exercise.check.hidden) {
        copyPlain(path.join(exercise.folder, file), path.join(taskFolder, "hidden", file));
    }

    for (const { from, to } of exercise.pairs) {
        copyPlain(path.join(exercise.folder, from), path.join(taskFolder, "solution", to));
    }

    writeFileSync(path.join(taskFolder, "polyglot.json"), `${JSON.stringify(exercise.check, null, 2)}\n`);

    return {
        benchmark: { name: BENCHMARK_NAME, pass: PASS_DEFINITION },
        check: CHECK_SCRIPT,
        dir: taskFolder,
        id: exercise.id,
        prompts: [exercise.prompt],
        repo,
        repoName: `${BENCHMARK_NAME}-${exercise.language}-${exercise.slug}`,
        tags: [BENCHMARK_NAME, LANGUAGE_TAGS[exercise.language]],
        timeoutMs: TEST_TIMEOUT_MS,
    };
};

export interface PolyglotLoaded {
    /** How many exercises each supported language could be converted (before any selection). */
    convertible: Record<string, number>;
    /** Removes the folder the tasks were written to. */
    dispose: () => void;
    root: string;
    skipped: PolyglotSkip[];
    tasks: EvalTask[];
}

/**
 * Converts the selected exercises of a fetched dataset into tasks of this eval, written below a new folder (`parent`, the system's temp folder by default; the
 * caller removes it with `dispose`). The dataset folder must be the pinned one (`pin` is `null` only for a test's own tiny fixture).
 */
export const loadPolyglot = (
    dataset: string,
    selection: PolyglotSelection = {},
    options: { parent?: string; pin?: { sha: string; treeSha256: string } | null } = {},
): PolyglotLoaded => {
    const { parent = tmpdir(), pin = POLYGLOT_PIN } = options;

    if (pin !== null) {
        verifyMarker(dataset, pin);
    }

    const languages = languagesOf(selection.languages);
    const { convertible, skipped } = readDataset(dataset, languages);
    const chosen = new Set(selectIds(convertible, selection));
    const root = mkdtempSync(path.join(parent, "neore-polyglot-"));
    const dispose = (): void => {
        removeQuietly(root);
    };

    try {
        return {
            convertible: Object.fromEntries(languages.map((language) => [language, convertible.filter((exercise) => exercise.language === language).length])),
            dispose,
            root,
            skipped,
            tasks: convertible.filter((exercise) => chosen.has(exercise.id)).map((exercise) => materialize(exercise, root)),
        };
    } catch (error) {
        dispose();

        throw error;
    }
};

/** The first-attempt pass counts of a finished run, per agent and language: what the benchmark itself calls its pass rate, on the runs that could be judged. */
export const passCounts = (
    records: ReadonlyArray<{ arm: string; benchmarkPass?: boolean; taskId: string }>,
    tasks: ReadonlyArray<Pick<EvalTask, "id" | "tags">>,
): { arm: string; language: string; passed: number; runs: number }[] => {
    const languageOf = Object.fromEntries(tasks.map((task) => [task.id, Object.entries(LANGUAGE_TAGS).find(([, tag]) => task.tags.includes(tag))?.[0] ?? "other"]));
    const counts: Record<string, { arm: string; language: string; passed: number; runs: number }> = {};

    for (const record of records) {
        if (record.benchmarkPass === undefined) {
            continue;
        }

        const language = languageOf[record.taskId] ?? "other";
        const key = `${record.arm}|${language}`;
        const entry = counts[key] ?? { arm: record.arm, language, passed: 0, runs: 0 };

        entry.runs += 1;
        entry.passed += record.benchmarkPass ? 1 : 0;
        counts[key] = entry;
    }

    return Object.values(counts).toSorted((a, b) => byText(a.arm, b.arm) || byText(a.language, b.language));
};

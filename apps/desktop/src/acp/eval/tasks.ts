/**
 * The coding eval's task set, read from `evals/coding/` (a runner-neutral folder: plain JSON, plain scripts, no import of
 * this package). Each task is a folder: `task.json` (id, repo, prompts, tags, check), the check script, an optional `setup/`
 * overlay copied over the repository before the agent starts, and a `solution/` overlay that is the reference answer.
 * The check script and the solution are never copied into the agent's working copy.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EVALS_ROOT = path.resolve(fileURLToPath(new URL("../../../../../evals/coding/", import.meta.url)));

/** The outside benchmark a task comes from (`polyglot.ts`): its name, and what the benchmark's own pass means for a run of it. */
export interface BenchmarkInfo {
    name: string;
    pass: string;
}

export interface EvalTask {
    /** Set on a task converted from an outside benchmark: the runs of it also record `benchmarkPass`. */
    benchmark?: BenchmarkInfo;
    /** Absolute path of the check script: exit 0 is success, anything else is failure. */
    check: string;
    dir: string;
    id: string;
    /** The model calls a long-session task is designed to need; it is a design note, nothing here enforces it. */
    minModelCalls?: number;
    /** One prompt per turn, all sent in ONE session, in order. */
    prompts: string[];
    /** How long one prompt of this task may run, when it needs another limit than the run's (the harder tracks: 10, 25 and 15 minutes): `promptTimeoutMs` of `task.json`. */
    promptTimeoutMs?: number;
    /** Absolute path of the fixture repository the working copy starts from. */
    repo: string;
    repoName: string;
    /** The most one run of this task may cost, in dollars, when it needs another cap than the run's (`runMaxCostUsd` of `task.json`): a long session costs more than a bug fix. */
    runMaxCostUsd?: number;
    tags: string[];
    timeoutMs: number;
}

/** The sets a bar is judged on: the whole set, and the tasks tagged for each slice. */
export const SET_NAMES = ["all", "s3a", "s4a", "s4b", "s6"] as const;

export type SetName = (typeof SET_NAMES)[number];

/** What the plan requires of the set (S0). */
export const REQUIRED = { perTag: 4, shared: 20, total: 36 } as const;

const TAGS_OF_SLICES = ["s3a", "s4a", "s4b", "s6"] as const;

export const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

const parseTask = (folder: string, root: string): EvalTask => {
    const meta = JSON.parse(readFileSync(path.join(folder, "task.json"), "utf8")) as Record<string, unknown>;
    const id = path.basename(folder);

    if (meta.id !== id) {
        throw new Error(`${id}: task.json names the id ${String(meta.id)}`);
    }

    if (typeof meta.repo !== "string" || typeof meta.check !== "string" || !isStringArray(meta.prompts) || !isStringArray(meta.tags)) {
        throw new Error(`${id}: task.json needs repo, check, prompts and tags`);
    }

    if (meta.prompts.length === 0 || meta.prompts.some((prompt) => prompt.trim() === "")) {
        throw new Error(`${id}: a task needs at least one non-empty prompt`);
    }

    for (const name of ["promptTimeoutMs", "runMaxCostUsd"]) {
        if (meta[name] !== undefined && !(typeof meta[name] === "number" && Number.isFinite(meta[name]) && meta[name] > 0)) {
            throw new Error(`${id}: ${name} must be a positive number`);
        }
    }

    return {
        check: path.join(folder, meta.check),
        dir: folder,
        id,
        ...(typeof meta.minModelCalls === "number" && { minModelCalls: meta.minModelCalls }),
        prompts: meta.prompts,
        ...(typeof meta.promptTimeoutMs === "number" && { promptTimeoutMs: meta.promptTimeoutMs }),
        ...(typeof meta.runMaxCostUsd === "number" && { runMaxCostUsd: meta.runMaxCostUsd }),
        repo: path.join(root, "repos", meta.repo),
        repoName: meta.repo,
        tags: meta.tags,
        timeoutMs: typeof meta.timeoutMs === "number" ? meta.timeoutMs : 60_000,
    };
};

/** Tags of the harder tracks (plan 050): a task with one is not in the plan's 36-task set, so `loadTasks` leaves it out unless asked. */
export const TRACK_TAGS = ["ta", "tb", "tc"] as const;

export interface LoadOptions {
    /** Also load the tasks of the harder tracks (`tc` first-party fixtures lives in this folder; `ta` and `tb` come from manifests, `real.ts`). */
    tracks?: boolean;
}

/** Every task of the set, sorted by id. */
export const loadTasks = (root: string = EVALS_ROOT, options: LoadOptions = {}): EvalTask[] => {
    const tasksFolder = path.join(root, "tasks");

    return readdirSync(tasksFolder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => parseTask(path.join(tasksFolder, entry.name), root))
        .filter((task) => options.tracks === true || task.tags.every((tag) => !(TRACK_TAGS as ReadonlyArray<string>).includes(tag)))
        .toSorted((a, b) => a.id.localeCompare(b.id));
};

export const tasksOfSet = (tasks: ReadonlyArray<EvalTask>, set: SetName): EvalTask[] =>
    set === "all" ? [...tasks] : tasks.filter((task) => task.tags.includes(set));

const problemsOfCounts = (tasks: ReadonlyArray<EvalTask>): string[] => {
    const problems: string[] = [];
    const count = (tag: string): number => tasks.filter((task) => task.tags.includes(tag)).length;

    if (tasks.length < REQUIRED.total) {
        problems.push(`${String(tasks.length)} tasks, at least ${String(REQUIRED.total)} are required`);
    }

    if (count("shared") < REQUIRED.shared) {
        problems.push(`${String(count("shared"))} shared tasks, at least ${String(REQUIRED.shared)} are required`);
    }

    for (const tag of TAGS_OF_SLICES) {
        if (count(tag) < REQUIRED.perTag) {
            problems.push(`${String(count(tag))} tasks tagged ${tag}, at least ${String(REQUIRED.perTag)} are required`);
        }
    }

    for (const language of ["ts", "py", "rs"]) {
        if (tasks.every((task) => !(task.tags.includes("shared") && task.tags.includes(language)))) {
            problems.push(`no shared task on the ${language} repository`);
        }
    }

    if (count("alternating") < 1) {
        problems.push("no alternating A-B-A-B looping fixture");
    }

    return problems;
};

const problemsOfTask = (task: EvalTask): string[] => {
    const problems: string[] = [];

    for (const [what, target] of [
        ["check", task.check],
        ["repo", task.repo],
        ["solution", path.join(task.dir, "solution")],
    ] as const) {
        if (!existsSync(target)) {
            problems.push(`${task.id}: the ${what} is missing (${path.relative(EVALS_ROOT, target)})`);
        }
    }

    if (task.tags.includes("s3a") && (task.prompts.length < 3 || (task.minModelCalls ?? 0) < 60)) {
        problems.push(`${task.id}: a long-session task needs at least 3 prompts and a design of 60 model calls`);
    }

    return problems;
};

/** What is wrong with the set against the plan's S0 requirements; empty when it is as required. */
export const validateTasks = (tasks: ReadonlyArray<EvalTask>): string[] => {
    const ids = new Set<string>();
    const duplicates = tasks.flatMap((task) => {
        const seen = ids.has(task.id);

        ids.add(task.id);

        return seen ? [`${task.id}: the id is used twice`] : [];
    });

    return [...problemsOfCounts(tasks), ...duplicates, ...tasks.flatMap((task) => problemsOfTask(task))];
};

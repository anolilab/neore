/**
 * The tasks of the harder coding tracks (plan 050), which the plan's 36-task set does not hold:
 *
 * - Track A: bug-fix pull requests merged after the model's cutoff, each pinned at the first parent of its merge commit, with the pull request's tests withheld.
 * - Track B: long sessions on large repositories (our own change requests, hidden tests and rule checker).
 * - Track C: first-party fixtures in `evals/coding/tasks/c-*` (they are in the repository, so they need no build).
 *
 * Tracks A and B are built, not committed: the repository holds only their manifests (`evals/coding/real/manifests/`), and `evals/coding/real/{fetch,build}.mjs` turn them
 * into a folder of the same layout as `evals/coding/` (`tasks/<id>/` and `repos/<id>/`) plus a marker file naming what was built. This module reads that folder, refuses
 * one that is not what the marker says or whose manifests break the selection rules (`manifest.mjs`), and hands the tasks to the runner like any other. The check of every
 * task is `evals/coding/real/check.mjs` (hidden tests, integrity gate, build gate, the language's test command), run in the check image for Tracks A and B.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { EvalTask } from "./tasks";
import { EVALS_ROOT, loadTasks } from "./tasks";

export const REAL_TRACKS = ["a", "b", "c"] as const;

export type RealTrack = (typeof REAL_TRACKS)[number];

export const isRealTrack = (value: string): value is RealTrack => (REAL_TRACKS as ReadonlyArray<string>).includes(value);

/** The file `build.mjs` leaves at the top of a built folder: what it built, from which pins. */
export const MARKER = ".real-build.json";

/** How long one prompt of a task of the track may run (the plan's step 6): 10 minutes for a pull request, 25 for a long session, 15 for a fixture. */
export const PROMPT_LIMITS_MS: Readonly<Record<RealTrack, number>> = { a: 600_000, b: 1_500_000, c: 900_000 };

/** The most one run may cost, by track (dollars): the pilot's per-run caps, 3 for a bug fix or a fixture and 6 for a long session of 30 prompts or more. */
export const RUN_CAPS_USD: Readonly<Record<RealTrack, number>> = { a: 3, b: 6, c: 3 };

interface Marker {
    schema: 1;
    tasks: { id: string; track: string; treeSha256: string }[];
}

interface ManifestRules {
    validateManifest: (manifest: unknown) => string[];
}

const rules = async (): Promise<ManifestRules> => (await import(pathToFileURL(path.join(EVALS_ROOT, "real", "manifest.mjs")).href)) as ManifestRules;

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

/** What is wrong with a built task of Track A or B, as sentences; empty when it is as `build.mjs` leaves it. */
const problemsOfBuilt = async (task: EvalTask, track: "a" | "b", marked: Marker["tasks"]): Promise<string[]> => {
    const problems: string[] = [];
    const entry = marked.find((candidate) => candidate.id === task.id);

    if (entry === undefined || entry.track !== track) {
        problems.push(`${task.id}: the marker of the built folder does not name it as a task of track ${track}`);
    }

    for (const [what, target] of [
        ["the repository", task.repo],
        ["the check", task.check],
    ] as const) {
        if (!existsSync(target)) {
            problems.push(`${task.id}: ${what} is missing (${target})`);
        }
    }

    for (const name of ["real.json", "guard.txt", "manifest.json"]) {
        if (!existsSync(path.join(task.dir, name))) {
            problems.push(`${task.id}: ${name} is missing`);
        }
    }

    const specFile = path.join(task.dir, "real.json");

    if (existsSync(specFile)) {
        const spec = readJson(specFile) as { requireImage?: unknown; schema?: unknown };

        if (spec.schema !== 1 || spec.requireImage !== true) {
            problems.push(`${task.id}: real.json must be schema 1 and require the check image`);
        }
    }

    const manifestFile = path.join(task.dir, "manifest.json");

    if (existsSync(manifestFile)) {
        const { validateManifest } = await rules();

        const found = validateManifest(readJson(manifestFile));

        for (const problem of found) {
            problems.push(`${task.id}: ${problem}`);
        }
    }

    return problems;
};

export interface RealLoaded {
    tasks: EvalTask[];
}

const withLimit = (task: EvalTask, track: RealTrack): EvalTask => {
    return { ...task, promptTimeoutMs: task.promptTimeoutMs ?? PROMPT_LIMITS_MS[track], runMaxCostUsd: task.runMaxCostUsd ?? RUN_CAPS_USD[track] };
};

/** The tasks of one built track, with the problems of the folder, its marker and each task. */
const loadBuilt = async (track: "a" | "b", folder: string | undefined): Promise<{ problems: string[]; tasks: EvalTask[] }> => {
    if (folder === undefined || folder === "") {
        return { problems: [`track ${track} is built from manifests: name the folder build.mjs wrote (EVAL_ACP_REAL)`], tasks: [] };
    }

    const markerFile = path.join(folder, MARKER);

    if (!existsSync(markerFile)) {
        return { problems: [`${folder} is not a built folder (no ${MARKER}): run evals/coding/real/build.mjs`], tasks: [] };
    }

    const marker = readJson(markerFile) as Marker;

    if (marker.schema !== 1 || !Array.isArray(marker.tasks)) {
        return { problems: [`${markerFile} is not a marker this loader reads`], tasks: [] };
    }

    const built = loadTasks(folder, { tracks: true }).filter((task) => task.tags.includes(`t${track}`));
    const missing = marker.tasks.filter((entry) => entry.track === track && built.every((task) => task.id !== entry.id));
    const problems = missing.map((entry) => `${entry.id}: named by the marker, but there is no task of that id (tagged t${track}) in ${folder}`);

    for (const task of built) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files, read in turn
        problems.push(...(await problemsOfBuilt(task, track, marker.tasks)));
    }

    return { problems, tasks: built.map((task) => withLimit(task, track)) };
};

/**
 * The tasks of the tracks asked for. Track C is read from the repository; Tracks A and B from `folder` (what `build.mjs` wrote). Throws, naming every problem, when the
 * folder is missing, is not a build, or holds a task that breaks a rule: nothing is paid for before the set is sound.
 */
export const loadReal = async (tracks: ReadonlyArray<RealTrack>, folder?: string): Promise<RealLoaded> => {
    const tasks: EvalTask[] = [];
    const problems: string[] = [];
    const builtTracks = tracks.filter((entry): entry is "a" | "b" => entry === "a" || entry === "b");

    if (tracks.includes("c")) {
        tasks.push(...loadTasks(EVALS_ROOT, { tracks: true }).filter((task) => task.tags.includes("tc")).map((task) => withLimit(task, "c")));
    }

    for (const track of builtTracks) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files, read in turn
        const loaded = await loadBuilt(track, folder);

        problems.push(...loaded.problems);
        tasks.push(...loaded.tasks);
    }

    if (problems.length > 0) {
        throw new Error(`the harder-track tasks are not sound: ${problems.join("; ")}`);
    }

    return { tasks: tasks.toSorted((a, b) => a.id.localeCompare(b.id)) };
};

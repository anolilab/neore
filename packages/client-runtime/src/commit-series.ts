/**
 * The rules of several commits made from one set of changes: the files as the computer's plan found them, the commits the person edits (each file
 * in at most one, the rest uncommitted), a model's proposed grouping judged as untrusted text, and what a failed commit says about itself. Nothing
 * here commits: each commit goes the way one commit does (`host-commit.ts`), naming the plan's token.
 */
import { cutText } from "@neore/ai/utils/cut-text";

import { COMMIT_MESSAGE_MAX, commitMessageFits } from "./host-commit";

/** The most commits one proposal holds: each is a call to the computer, made one after the other. */
export const SERIES_COMMITS_MAX = 10;

export type PlannedState = "added" | "changed" | "deleted" | "partly_staged" | "renamed";

export interface PlannedFile {
    /** Other files renamed or copied from {@link PlannedFile.from}: the same commit takes them too. */
    alongside?: string[];
    /** The path a renamed or copied file came from: the same commit takes both. */
    from?: string;
    /** What the old path itself holds to commit, when it has a change of its own (something new stands there, or a copy's source was edited). */
    fromState?: PlannedState;
    path: string;
    state: PlannedState;
}

const STATES: Record<string, PlannedState> = { A: "added", D: "deleted", M: "changed", P: "partly_staged" };

/** The index a rename's state names its old path by: `R<index>`. */
const renamedFrom = (state: string): number | undefined => (state.startsWith("R") ? Number(state.slice(1)) : undefined);

/** The one row for the paths renamed or copied from `source`, which travel with it and with each other. */
const movedFileOf = (paths: ReadonlyArray<string>, states: ReadonlyArray<string>, source: number, targets: ReadonlyArray<string>): PlannedFile => {
    const from = paths[source];
    const fromState = STATES[states[source] ?? ""];
    const [path = "", ...alongside] = targets;

    return {
        path,
        // An old path staged in part holds the whole row back: its commit would have to take it.
        state: fromState === "partly_staged" ? "partly_staged" : "renamed",
        ...(from !== undefined && { from }),
        ...(fromState !== undefined && { fromState }),
        ...(alongside.length > 0 && { alongside }),
    };
};

/**
 * The files with something to commit, from the paths that were sent and the computer's state for each, by index. The old path of a renamed or copied
 * file is no row of its own: the commit that takes the new one takes it too, and the row says when it holds a change of its own. `undefined` when the
 * answer is not one for these paths.
 */
export const plannedFilesOf = (paths: ReadonlyArray<string>, states: ReadonlyArray<string>): PlannedFile[] | undefined => {
    if (paths.length !== states.length) {
        return undefined;
    }

    const moved = new Map<number, string[]>();

    for (const [index, path] of paths.entries()) {
        const source = renamedFrom(states[index] ?? "");

        if (source !== undefined) {
            moved.set(source, [...(moved.get(source) ?? []), path]);
        }
    }

    return paths.flatMap((path, index): PlannedFile[] => {
        if (moved.has(index)) {
            return [];
        }

        const state = states[index] ?? "";
        const source = renamedFrom(state);

        if (source !== undefined) {
            const targets = moved.get(source) ?? [];

            // One row, at the first of them.
            return targets[0] === path ? [movedFileOf(paths, states, source, targets)] : [];
        }

        const known = STATES[state];

        return known === undefined ? [] : [{ path, state: known }];
    });
};

/** A file staged in part is in no commit: staging it again would replace what the person staged. */
export const isCommittable = (file: PlannedFile): boolean => file.state !== "partly_staged";

export interface ProposedCommit {
    /** {@link PlannedFile.path}s. */
    files: string[];
    id: number;
    message: string;
}

/** The starting point: every file a commit can take, in one commit. A proposal that cannot be used leaves the commits as they are. */
export const oneCommitOf = (files: ReadonlyArray<PlannedFile>, message: string): ProposedCommit[] => [
    { files: files.filter((file) => isCommittable(file)).map((file) => file.path), id: 1, message },
];

/** The commits with `path` in the commit `to`, and in none when `to` is left out. */
export const moveFile = (commits: ReadonlyArray<ProposedCommit>, path: string, to?: number): ProposedCommit[] =>
    commits.map((commit) => {
        const files = commit.files.filter((file) => file !== path);

        return { ...commit, files: commit.id === to ? [...files, path] : files };
    });

export const addCommit = (commits: ReadonlyArray<ProposedCommit>): ProposedCommit[] =>
    commits.length >= SERIES_COMMITS_MAX ? [...commits] : [...commits, { files: [], id: Math.max(0, ...commits.map((commit) => commit.id)) + 1, message: "" }];

/** Its files become uncommitted ones. */
export const dropCommit = (commits: ReadonlyArray<ProposedCommit>, id: number): ProposedCommit[] => commits.filter((commit) => commit.id !== id);

/** What the commit names to the computer: its files, and with each moved one its old path and what moved with it. */
export const commitPathsOf = (commit: ProposedCommit, files: ReadonlyArray<PlannedFile>): string[] => {
    const chosen = new Set(commit.files);

    return files
        .filter((file) => chosen.has(file.path))
        .flatMap(({ alongside = [], from, path }) => [...(from === undefined ? [] : [from]), path, ...alongside]);
};

/** Every commit shown has a file and a message the computer takes: what is committed is exactly what is shown, so none is skipped. */
export const isSeriesReady = (commits: ReadonlyArray<ProposedCommit>): boolean =>
    commits.length > 0 && commits.every((commit) => commit.files.length > 0 && commit.message.trim() !== "" && commitMessageFits(commit.message));

/** A list of files and messages for up to {@link SERIES_COMMITS_MAX} commits is far under this. */
const ANSWER_CHARS_MAX = 100_000;

/** A fence on a line of its own. Inside a json string there is no line break, so a message that quotes a fence has none. */
const JSON_FENCE_LINE = /^[ \t]*```json[ \t\r]*$/mu;

/** The json object of a reply: from the first brace to the last, in its last fenced json block when it has one. */
const jsonOf = (answer: string): unknown => {
    const fenced = cutText(answer, ANSWER_CHARS_MAX).split(JSON_FENCE_LINE).at(-1) ?? "";
    const start = fenced.indexOf("{");
    const end = fenced.lastIndexOf("}");

    if (start === -1 || end < start) {
        return undefined;
    }

    try {
        return JSON.parse(fenced.slice(start, end + 1)) as unknown;
    } catch {
        return undefined;
    }
};

const CARRIAGE_RETURNS = /\r\n?/gu;

/** One proposed commit, its files named by number or path, or `undefined`. `taken` holds the paths earlier commits have. */
const commitOf = (value: unknown, files: ReadonlyArray<PlannedFile>, taken: Set<string>): Omit<ProposedCommit, "id"> | undefined => {
    const { files: named, message } = (typeof value === "object" && value !== null ? value : {}) as { files?: unknown; message?: unknown };

    if (typeof message !== "string" || message.trim() === "" || message.length > COMMIT_MESSAGE_MAX || !Array.isArray(named) || named.length === 0) {
        return undefined;
    }

    const text = message.replaceAll(CARRIAGE_RETURNS, "\n").trimEnd();
    const paths: string[] = [];

    for (const entry of named as unknown[]) {
        const file = typeof entry === "number" ? files[entry] : files.find((candidate) => candidate.path === entry);

        if (file === undefined || !isCommittable(file) || taken.has(file.path)) {
            return undefined;
        }

        taken.add(file.path);
        paths.push(file.path);
    }

    return commitMessageFits(text) ? { files: paths, message: text } : undefined;
};

/**
 * The commits of a model's answer, `{ "commits": [{ "message", "files" }] }`, where a file is its number in `files` or its path. The answer is
 * untrusted: one unknown or repeated file, an empty commit, an unusable message or too many commits, and none of it is used. A file it leaves
 * out stays uncommitted.
 */
export const commitsFromAnswer = (answer: string, files: ReadonlyArray<PlannedFile>): ProposedCommit[] | undefined => {
    const { commits } = (jsonOf(answer) ?? {}) as { commits?: unknown };

    if (!Array.isArray(commits) || commits.length === 0 || commits.length > SERIES_COMMITS_MAX) {
        return undefined;
    }

    const taken = new Set<string>();
    const read = commits.map((commit) => commitOf(commit, files, taken));

    return read.every((commit) => commit !== undefined)
        ? read.map((commit, index) => {
              return { ...commit, id: index + 1 };
          })
        : undefined;
};

/**
 * What became of a commit that did not succeed: certainly not made, made on the computer but certainly not pushed, made with nothing saying
 * whether the push arrived, or not known at all.
 */
export type FailedCommitOutcome = "not_made" | "not_pushed" | "push_unknown" | "unknown";

// The backend's phrases (`acp/lib/commit-input.ts#commitReasonOf`) that leave a commit on the computer. A push that git says failed may have
// arrived: a connection can drop after the server took it.
const NOT_PUSHED = "A hook changed what the commit holds, so it was not pushed; the commit stays on this computer.";
const PUSH_UNKNOWN = "The commit was made here, but the push was refused or failed, and nothing was forced.";

/** The ones after which nothing says whether it was made. */
const NOT_KNOWN: ReadonlySet<string> = new Set([
    "Git did not finish in time.",
    "The app restarted before the commit finished, so the commit or the push may or may not have been made.",
    "The commit was cancelled.",
    // A finished call whose result cannot be read (`acp/commit.ts#getHostCommit`): it may have committed and pushed.
    "The computer's answer was not one this app can read.",
    "The computer could not commit and push.",
    "The computer did not answer.",
]);

export const outcomeOfFailedCommit = (reason: string | undefined): FailedCommitOutcome => {
    if (reason === undefined || NOT_KNOWN.has(reason)) {
        return "unknown";
    }

    if (reason === PUSH_UNKNOWN) {
        return "push_unknown";
    }

    return reason === NOT_PUSHED ? "not_pushed" : "not_made";
};

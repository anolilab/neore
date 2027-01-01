/**
 * The rules of several commits made from one set of changes: the files as the computer's plan found them, the commits the person edits (each file
 * in at most one, the rest uncommitted), a model's proposed grouping judged as untrusted text, and what a failed commit says about itself. Nothing
 * here commits: each commit goes the way one commit does (`host-commit.ts`), naming the plan's token.
 */
import { COMMIT_MESSAGE_MAX, commitMessageFits } from "./host-commit";

/** The most commits one proposal holds: each is a call to the computer, made one after the other. */
export const SERIES_COMMITS_MAX = 10;

export type PlannedState = "added" | "changed" | "deleted" | "partly_staged" | "renamed";

export interface PlannedFile {
    /** The path a renamed file had: the same commit takes both. */
    from?: string;
    path: string;
    state: PlannedState;
}

const STATES: Record<string, PlannedState> = { A: "added", D: "deleted", M: "changed", P: "partly_staged" };

/** The index a rename's state names its old path by: `R<index>`. */
const renamedFrom = (state: string): number | undefined => (state.startsWith("R") ? Number(state.slice(1)) : undefined);

/**
 * The files with something to commit, from the paths that were sent and the computer's state for each, by index. The old path of a renamed file is
 * no file of its own, even where something new stands there: the commit that takes the rename takes both. `undefined` when the answer is not one
 * for these paths.
 */
export const plannedFilesOf = (paths: ReadonlyArray<string>, states: ReadonlyArray<string>): PlannedFile[] | undefined => {
    if (paths.length !== states.length) {
        return undefined;
    }

    const sources = new Set(states.map((state) => renamedFrom(state)));

    return paths.flatMap((path, index): PlannedFile[] => {
        if (sources.has(index)) {
            return [];
        }

        const state = states[index] ?? "";
        const source = renamedFrom(state);

        if (source !== undefined) {
            const from = paths[source];

            return [{ path, state: "renamed", ...(from !== undefined && { from }) }];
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

/** What the commit names to the computer: its files, and the old path of each renamed one. */
export const commitPathsOf = (commit: ProposedCommit, files: ReadonlyArray<PlannedFile>): string[] => {
    const chosen = new Set(commit.files);

    return files.filter((file) => chosen.has(file.path)).flatMap((file) => (file.from === undefined ? [file.path] : [file.from, file.path]));
};

/** Every commit shown has a file and a message the computer takes: what is committed is exactly what is shown, so none is skipped. */
export const isSeriesReady = (commits: ReadonlyArray<ProposedCommit>): boolean =>
    commits.length > 0 && commits.every((commit) => commit.files.length > 0 && commit.message.trim() !== "" && commitMessageFits(commit.message));

/** A list of files and messages for up to {@link SERIES_COMMITS_MAX} commits is far under this. */
const ANSWER_CHARS_MAX = 100_000;

/** The json object of a reply: from the first brace to the last, in its last fenced json block when it has one. */
const jsonOf = (answer: string): unknown => {
    const fenced = answer.slice(0, ANSWER_CHARS_MAX).split("```json").at(-1) ?? "";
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

/** What became of a commit that did not succeed: certainly not made, made on the computer but not pushed, or not known. */
export type FailedCommitOutcome = "not_made" | "not_pushed" | "unknown";

/** The backend's phrases (`acp/lib/commit-input.ts#commitReasonOf`) that leave a commit on the computer. */
const NOT_PUSHED: ReadonlySet<string> = new Set([
    "A hook changed what the commit holds, so it was not pushed; the commit stays on this computer.",
    "The commit was made here, but the push was refused or failed, and nothing was forced.",
]);

/** The ones after which nothing says whether it was made. */
const NOT_KNOWN: ReadonlySet<string> = new Set([
    "Git did not finish in time.",
    "The app restarted before the commit finished, so the commit or the push may or may not have been made.",
    "The commit was cancelled.",
    "The computer could not commit and push.",
    "The computer did not answer.",
]);

export const outcomeOfFailedCommit = (reason: string | undefined): FailedCommitOutcome => {
    if (reason === undefined || NOT_KNOWN.has(reason)) {
        return "unknown";
    }

    return NOT_PUSHED.has(reason) ? "not_pushed" : "not_made";
};

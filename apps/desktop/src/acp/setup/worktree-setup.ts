/**
 * The repository's `.neore/setup` in a worktree a start has just made. It runs only the script the person approved for that folder in the
 * device window, read and hashed again from the new checkout; anything else is skipped with a note. A failure never stops the agent: it gets
 * the note. The notes are the only words about a run that leave this computer, so they hold no path, script text or output.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "../../atomic-file";
import type { Spawner } from "../process";
import type { AcpView } from "../types";
import type { SetupApproval, SetupApprovals } from "./approvals";
import type { SetupOutcome } from "./run";
import { runSetupScript, SETUP_TIMEOUT_MS } from "./run";
import type { SetupScript } from "./script";
import { MAX_SETUP_BYTES, readSetupScript } from "./script";

/**
 * How long a message waits for a session whose agent is held until setup ends: the script's own limit and the start after it. The backend
 * gives such a session as long to open (`WORKTREE_SETUP_MS` in `backend/lunora/acp/lib/constants.ts`, whose test reads this).
 */
export const SETUP_OPEN_WAIT_MS = 7 * 60_000;

/** The most of a log the window is shown. */
const SHOWN_LOG_BYTES = 16 * 1024;
/** How many folders' skipped scripts and last results are remembered while the app runs. */
const MAX_REMEMBERED = 20;

const SUBJECT = "Neore: the repository's setup script (.neore/setup)";
const WHERE = "in the Neore app on that computer, under Coding agents, Folder features, Setup script";

export const SETUP_NOTES = {
    changed: `${SUBJECT} did not run: it differs from the one you approved. Review and approve it ${WHERE}.`,
    invalid: `${SUBJECT} did not run: it has to be a plain text file inside the worktree, at most ${String(MAX_SETUP_BYTES / 1024)} KiB, without hidden characters.`,
    notApproved: `${SUBJECT} did not run: it is not approved. To run it in new worktrees, approve it ${WHERE}.`,
    notStarted: `${SUBJECT} could not be started. The worktree may be missing what it installs.`,
    stopped: `${SUBJECT} was stopped before it ended. The worktree may be missing what it installs.`,
    timeout: `${SUBJECT} did not end within ${String(SETUP_TIMEOUT_MS / 60_000)} minutes and was stopped. The worktree may be missing what it installs.`,
    windows: `${SUBJECT} was not run: setup scripts are not run on Windows.`,
} as const;

/**
 * The notes for a script that was not run: the chat's alone. An agent told that a script waits for approval could run it itself, which is
 * what the person has not agreed to.
 */
export const SETUP_SKIPPED_NOTES: ReadonlySet<string> = new Set([SETUP_NOTES.changed, SETUP_NOTES.invalid, SETUP_NOTES.notApproved, SETUP_NOTES.windows]);

const failedNote = (code: number | null): string =>
    `${SUBJECT} failed ${code === null ? "because a signal ended it" : `with exit code ${String(code)}`}. The worktree may be missing what it installs.`;

const noteOf = (outcome: SetupOutcome): string | undefined => {
    switch (outcome.status) {
    case "failed": {
        return failedNote(outcome.code);
    }
    case "finished": {
        return undefined;
    }
    case "not_started": {
        return SETUP_NOTES.notStarted;
    }
    case "stopped": {
        return SETUP_NOTES.stopped;
    }
    default: {
        return SETUP_NOTES.timeout;
    }
    }
};

/** A script that is not run, with its note; or a run under way. `ended` gives the note of a run that did not finish well, and never rejects. */
export type SetupStart = { ended: Promise<string | undefined>; hold: boolean } | { note: string };

/** What a setup run is registered with while it goes (`CloneRuns`): a quit asks first, the worktree is in use, and an unpair stops it. */
export interface SetupRuns {
    begin: (id: string, folder: string) => AbortSignal;
    cancel: (id: string) => void;
    end: (id: string) => void;
}

/** What the window shows for one approved folder. */
export interface SetupView {
    /** An approval exists, for this version of the script or another. */
    approved: boolean;
    hash?: string;
    hold: boolean;
    last?: { output: string; result: string };
    running: boolean;
    script?: string;
    state: "approved" | "changed" | "invalid" | "none" | "unapproved";
    /** The script of the last new worktree that was skipped, when it is not the folder's own (its branch holds another version). */
    worktree?: { approved: boolean; hash: string; script: string };
}

export interface WorktreeSetupOptions {
    approvals: SetupApprovals;
    /** The core's environment for a setup script in this worktree (`acpSetupEnvAsync`). */
    environment: (worktree: string) => Promise<Record<string, string>>;
    log?: (message: string) => void;
    /** Where the output logs are kept: the app's own folder, never the worktree, which an untracked file would make unclean. */
    logDirectory: string;
    platform?: NodeJS.Platform;
    runs: SetupRuns;
    spawn: Spawner;
    timeoutMs?: number;
}

/** The approved folder the window names by its id, from the core's own list. */
export const approvedFolderOf = (view: Pick<AcpView, "consents">, folderId: string): string => {
    const consent = view.consents.find((candidate) => candidate.folderId === folderId);

    if (consent === undefined) {
        throw new Error("that folder is not approved on this computer");
    }

    return consent.folderPath;
};

const runIdOf = (sessionId: string): string => `setup:${sessionId}`;

const remember = <Value>(map: Map<string, Value>, key: string, value: Value): void => {
    map.delete(key);
    map.set(key, value);

    if (map.size > MAX_REMEMBERED) {
        map.delete(map.keys().next().value as string);
    }
};

export class WorktreeSetup {
    /** Session id to the approved folder of its run. */
    private readonly running = new Map<string, string>();

    private readonly skipped = new Map<string, { hash: string; text: string }>();

    private readonly results = new Map<string, string>();

    public constructor(private readonly options: WorktreeSetupOptions) {}

    /**
     * For a worktree this start has just made: `undefined` when it holds no setup script, else a note when it is not run, or the run.
     * Never throws: nothing about setup stops a start.
     */
    public async begin(sessionId: string, folder: string, worktree: string): Promise<SetupStart | undefined> {
        try {
            const script = await readSetupScript(worktree);

            if (script.state === "none") {
                return undefined;
            }

            if ((this.options.platform ?? process.platform) === "win32") {
                return { note: SETUP_NOTES.windows };
            }

            const approval = this.options.approvals.get(folder);
            const refusal = this.refusalOf(folder, script, approval);

            if (refusal !== undefined || approval === undefined) {
                return { note: refusal ?? SETUP_NOTES.notApproved };
            }

            const id = runIdOf(sessionId);
            const signal = this.options.runs.begin(id, worktree);

            this.running.set(sessionId, folder);

            return { ended: this.run({ folder, id, sessionId, signal, worktree }), hold: approval.hold };
        } catch (error) {
            this.options.log?.(`[acp-setup] the setup script could not be looked at: ${(error as Error).message}`);

            return { note: SETUP_NOTES.notStarted };
        }
    }

    /** A Stop of the session's thread ends its run. */
    public stop(sessionId: string): void {
        if (this.running.has(sessionId)) {
            this.options.runs.cancel(runIdOf(sessionId));
        }
    }

    public async view(folder: string): Promise<SetupView> {
        const script = await readSetupScript(folder);
        const approval = this.options.approvals.get(folder);
        const skipped = this.skipped.get(folder);
        const current = script.state === "ok" ? script : undefined;
        let state: SetupView["state"] = script.state === "ok" ? "unapproved" : script.state;

        if (current !== undefined && approval !== undefined) {
            state = approval.hash === current.hash ? "approved" : "changed";
        }

        const last = await this.lastRun(folder);

        return {
            approved: approval !== undefined,
            hold: approval?.hold ?? true,
            running: new Set(this.running.values()).has(folder),
            state,
            ...(current !== undefined && { hash: current.hash, script: current.text }),
            ...(last !== undefined && { last }),
            ...(skipped !== undefined && skipped.hash !== current?.hash && { worktree: { approved: approval?.hash === skipped.hash, hash: skipped.hash, script: skipped.text } }),
        };
    }

    /** Approves the script whose hash the person was shown: the folder's own, or the one a new worktree was skipped with. */
    public async approve(folder: string, hash: string): Promise<void> {
        const script = await readSetupScript(folder);

        if ((script.state !== "ok" || script.hash !== hash) && this.skipped.get(folder)?.hash !== hash) {
            throw new Error("the setup script changed; review it again");
        }

        this.options.approvals.approve(folder, hash);
    }

    public setHold(folder: string, hold: boolean): void {
        this.options.approvals.setHold(folder, hold);
    }

    /** Takes the approval back, and ends what runs under it. */
    public async revoke(folder: string): Promise<void> {
        this.options.approvals.revoke(folder);

        for (const [sessionId, running] of this.running) {
            if (running === folder) {
                this.stop(sessionId);
            }
        }

        await rm(this.logFile(folder), { force: true });
        this.results.delete(folder);
    }

    private refusalOf(folder: string, script: SetupScript, approval: SetupApproval | undefined): string | undefined {
        if (script.state !== "ok") {
            return SETUP_NOTES.invalid;
        }

        if (approval?.hash === script.hash) {
            return undefined;
        }

        // Kept so the person can read and approve it: it may not be the version their own checkout holds.
        remember(this.skipped, folder, { hash: script.hash, text: script.text });

        return approval === undefined ? SETUP_NOTES.notApproved : SETUP_NOTES.changed;
    }

    private async run({ folder, id, sessionId, signal, worktree }: { folder: string; id: string; sessionId: string; signal: AbortSignal; worktree: string }): Promise<string | undefined> {
        try {
            // Asked first: it can take seconds, and nothing may pass between the last look at the script and its start.
            const env = await this.options.environment(worktree);
            const script = await readSetupScript(worktree);
            const approval = this.options.approvals.get(folder);
            const refusal = script.state === "none" ? SETUP_NOTES.changed : this.refusalOf(folder, script, approval);

            if (refusal !== undefined || approval === undefined) {
                return refusal ?? SETUP_NOTES.notApproved;
            }

            const { outcome, output } = await runSetupScript({ cwd: worktree, env, signal, spawn: this.options.spawn, timeoutMs: this.options.timeoutMs });
            const note = noteOf(outcome);

            remember(this.results, folder, note ?? `${SUBJECT} ran to the end.`);
            await this.keepLog(folder, output);

            return note;
        } catch (error) {
            this.options.log?.(`[acp-setup] the setup script did not run: ${(error as Error).message}`);

            return SETUP_NOTES.notStarted;
        } finally {
            this.running.delete(sessionId);
            this.options.runs.end(id);
        }
    }

    private logFile(folder: string): string {
        return path.join(this.options.logDirectory, `${createHash("sha256").update(folder).digest("hex").slice(0, 32)}.log`);
    }

    private async keepLog(folder: string, output: Buffer): Promise<void> {
        try {
            await mkdir(this.options.logDirectory, { mode: 0o700, recursive: true });
            await writeFileAtomic(this.logFile(folder), output, { mode: 0o600 });
        } catch (error) {
            this.options.log?.(`[acp-setup] the output of the setup script was not kept: ${(error as Error).message}`);
        }
    }

    private async lastRun(folder: string): Promise<SetupView["last"]> {
        const result = this.results.get(folder);

        try {
            const output = await readFile(this.logFile(folder));

            return { output: output.subarray(-SHOWN_LOG_BYTES).toString("utf8"), result: result ?? "" };
        } catch {
            return result === undefined ? undefined : { output: "", result };
        }
    }
}

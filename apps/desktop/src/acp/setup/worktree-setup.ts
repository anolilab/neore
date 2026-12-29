/**
 * The repository's `.neore/setup` in a worktree a start has just made. It runs only the script the person approved for that folder in the
 * device window, read and hashed again from the new checkout; anything else is skipped with a note. A failure never stops the agent: it gets
 * the note. The notes are the only words about a run that leave this computer, so they hold no path, script text or output.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "../../atomic-file";
import { EARLY_CANCEL_MS } from "../clone";
import type { Spawner } from "../process";
import type { AcpView } from "../types";
import type { SetupApproval, SetupApprovals } from "./approvals";
import type { SetupOutcome } from "./run";
import { runSetupScript, SETUP_TIMEOUT_MS } from "./run";
import type { SetupScript } from "./script";
import { MAX_SETUP_BYTES, readSetupScript } from "./script";

/**
 * How long a message waits for the session of a start in a worktree, whatever its own envelope says: the setup script's own limit and the start
 * after it. The backend gives such a session as long to open (`WORKTREE_SETUP_MS` in `backend/lunora/acp/lib/constants.ts`, whose test reads this).
 */
export const SETUP_OPEN_WAIT_MS = 7 * 60_000;

/** The most of a log the window is shown. */
const SHOWN_LOG_BYTES = 16 * 1024;
/** How many folders' skipped scripts and last results are remembered while the app runs. */
const MAX_REMEMBERED = 20;
/** How many started sessions are remembered, for a Stop to find its thread's run. */
const MAX_SESSIONS = 500;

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
    begin: (id: string, folder?: string) => AbortSignal;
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
    /** Whether a message waits for this session to open: its agent is wanted, whatever a Stop of the thread's other sessions says. */
    awaited: (sessionId: string) => boolean;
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

const remember = <Value>(map: Map<string, Value>, key: string, value: Value, limit = MAX_REMEMBERED): void => {
    map.delete(key);
    map.set(key, value);

    if (map.size > limit) {
        map.delete(map.keys().next().value as string);
    }
};

/** A session a start in a worktree opened, or is opening: a Stop names it, and the run it ends is its thread's. */
interface Session {
    /** The turns named by the Stops that stand; absent when none does. */
    stoppedTurns?: Set<string>;
    threadId: string;
}

/** A run under way, by the id of the session whose start began it. */
interface Run {
    ended: Promise<unknown>;
    /** The approved folder whose script runs; absent for what comes before a checkout ({@link WorktreeSetup.before}). */
    folder?: string;
    threadId: string;
}

export class WorktreeSetup {
    private readonly sessions = new Map<string, Session>();

    /** Stops of sessions this has not been told of yet, with when the last came: the relay can deliver a Stop ahead of its start. */
    private readonly earlyStops = new Map<string, { at: number; turns: Set<string> }>();

    private readonly running = new Map<string, Run>();

    private readonly skipped = new Map<string, { hash: string; text: string }>();

    private readonly results = new Map<string, string>();

    public constructor(private readonly options: WorktreeSetupOptions) {}

    /**
     * Told of every start in a worktree before anything else: a later session of a thread then stops the run an earlier one began, and a Stop
     * that comes while the worktree is still being made is not lost.
     */
    public starting(sessionId: string, threadId: string): void {
        const early = this.earlyStops.get(sessionId);

        this.earlyStops.delete(sessionId);
        remember(this.sessions, sessionId, { threadId }, MAX_SESSIONS);

        // The Stop that overtook this start is a Stop of the thread, which is known only now.
        if (early !== undefined && Date.now() - early.at <= EARLY_CANCEL_MS) {
            this.stopThread(sessionId, threadId, early.turns);
        }
    }

    /**
     * A message sent to this session after a Stop: the person wants its agent again. The thread's other sessions stay marked. The message of a
     * turn a Stop named is the stopped one, delivered late: it changes nothing.
     */
    public wanted(sessionId: string, turnId: string): void {
        if (this.earlyStops.get(sessionId)?.turns.has(turnId) !== true) {
            this.earlyStops.delete(sessionId);
        }

        const session = this.sessions.get(sessionId);

        if (session?.stoppedTurns?.has(turnId) === false) {
            delete session.stoppedTurns;
        }
    }

    /** Runs what a start does ahead of its checkout. Whatever would end the start's script ends it: a Stop of the thread, a quit, an unpair. */
    public async before<Result>(sessionId: string, work: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
        const id = runIdOf(sessionId);
        const session = this.sessions.get(sessionId);
        const signal = this.options.runs.begin(id);

        if (session?.stoppedTurns !== undefined) {
            this.options.runs.cancel(id);
        }

        const ended = work(signal);

        this.running.set(sessionId, { ended, threadId: session?.threadId ?? sessionId });

        try {
            return await ended;
        } finally {
            this.running.delete(sessionId);
            this.options.runs.end(id);
        }
    }

    /**
     * For a worktree this start has just made: `undefined` when it holds no setup script, else a note when it is not run, or the run.
     * `isPaired` is asked right before the run is registered. Never throws: nothing about setup stops a start.
     */
    public async begin(sessionId: string, folder: string, worktree: string, isPaired: () => boolean): Promise<SetupStart | undefined> {
        try {
            const script = await readSetupScript(worktree);

            if (script.state === "none") {
                return undefined;
            }

            if ((this.options.platform ?? process.platform) === "win32") {
                return { note: SETUP_NOTES.windows };
            }

            const approved = this.approvalFor(folder, script);

            if (typeof approved === "string") {
                return { note: approved };
            }

            const session = this.sessions.get(sessionId);

            if (session?.stoppedTurns !== undefined) {
                return { ended: Promise.resolve(SETUP_NOTES.stopped), hold: approved.hold };
            }

            // Nothing is awaited between this and the registration, so an unpair either is seen here or finds the run.
            if (!isPaired()) {
                return { note: SETUP_NOTES.notStarted };
            }

            const id = runIdOf(sessionId);
            const signal = this.options.runs.begin(id, worktree);
            const run: Run = { ended: Promise.resolve(), folder, threadId: session?.threadId ?? sessionId };

            // Listed before it starts, so however soon it ends, it takes itself off the list afterwards.
            this.running.set(sessionId, run);

            let spawned: () => void = () => {};
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            const underWay = new Promise<void>((resolve) => {
                spawned = resolve;
            });
            const ended = this.run({ folder, id, sessionId, signal, spawned, worktree });

            run.ended = ended;
            // An agent that is not held starts as this returns, so the script is running by then. It runs by path: what the agent writes to the file
            // from then on can still reach it.
            await Promise.race([underWay, ended]);

            return { ended, hold: approved.hold };
        } catch (error) {
            this.options.log?.(`[acp-setup] the setup script could not be looked at: ${(error as Error).message}`);

            return { note: SETUP_NOTES.notStarted };
        }
    }

    /** A Stop of a session is one of its thread: it ends what runs for it, and none of the thread's sessions waiting to start does. */
    public stop(sessionId: string, turnId?: string): void {
        const session = this.sessions.get(sessionId);
        const turns = turnId === undefined ? [] : [turnId];

        if (session === undefined) {
            const earlier = this.earlyStops.get(sessionId)?.turns ?? [];

            remember(this.earlyStops, sessionId, { at: Date.now(), turns: new Set([...earlier, ...turns]) }, MAX_SESSIONS);
        }

        this.stopThread(sessionId, session?.threadId ?? sessionId, turns);
    }

    /** Whether a Stop of its thread came since this session's start was told of, with no message to it since. */
    public wasStopped(sessionId: string): boolean {
        return this.sessions.get(sessionId)?.stoppedTurns !== undefined;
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
            running: this.runs((run) => run.folder === folder).length > 0,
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

    /** Takes the approval back, ends what runs under it, and removes the log once nothing can write it again. */
    public async revoke(folder: string): Promise<void> {
        this.options.approvals.revoke(folder);
        this.skipped.delete(folder);

        const runs = this.runs((run) => run.folder === folder);

        for (const [startedBy] of runs) {
            this.options.runs.cancel(runIdOf(startedBy));
        }

        await Promise.all(runs.map(async ([, run]) => await run.ended));
        await rm(this.logFile(folder), { force: true });
        this.results.delete(folder);
    }

    /** Revokes every approval of a folder that is not in `folders`: an approval goes with the folder's last agent approval. */
    public async keepOnly(folders: ReadonlySet<string>): Promise<void> {
        // Each revoke forgets its approval before its first wait, so all of them are gone when this returns its promise.
        await Promise.all(
            this.options.approvals
                .folders()
                .filter((folder) => !folders.has(folder))
                .map(async (folder) => await this.revoke(folder)),
        );
    }

    /** Another session of the thread that a message waits for is left alone, with its run: that message was not the one stopped. */
    private stopThread(sessionId: string, threadId: string, turns: Iterable<string>): void {
        const isStopped = (id: string, ofThread: string): boolean => ofThread === threadId && (id === sessionId || !this.options.awaited(id));

        for (const [id, session] of this.sessions) {
            if (isStopped(id, session.threadId)) {
                session.stoppedTurns = new Set([...(session.stoppedTurns ?? []), ...turns]);
            }
        }

        for (const [startedBy, run] of this.running) {
            if (isStopped(startedBy, run.threadId)) {
                this.options.runs.cancel(runIdOf(startedBy));
            }
        }
    }

    private runs(matches: (run: Run) => boolean): [string, Run][] {
        return [...this.running].filter(([, run]) => matches(run));
    }

    /** The approval that covers this script, or the note that says why it is not run. */
    private approvalFor(folder: string, script: SetupScript): SetupApproval | string {
        if (script.state !== "ok") {
            return SETUP_NOTES.invalid;
        }

        const approval = this.options.approvals.get(folder);

        if (approval?.hash === script.hash) {
            return approval;
        }

        // Kept so the person can read and approve it: it may not be the version their own checkout holds.
        remember(this.skipped, folder, { hash: script.hash, text: script.text });

        return approval === undefined ? SETUP_NOTES.notApproved : SETUP_NOTES.changed;
    }

    private async run({ folder, id, sessionId, signal, spawned, worktree }: { folder: string; id: string; sessionId: string; signal: AbortSignal; spawned: () => void; worktree: string }): Promise<string | undefined> {
        try {
            // Asked first: it can take seconds, and nothing is to pass between the last look at the script and its start.
            const env = await this.options.environment(worktree);
            const script = await readSetupScript(worktree);
            const approved = script.state === "none" ? SETUP_NOTES.changed : this.approvalFor(folder, script);

            if (typeof approved === "string") {
                return approved;
            }

            const running = runSetupScript({ cwd: worktree, env, signal, spawn: this.options.spawn, timeoutMs: this.options.timeoutMs });

            spawned();

            const { outcome, output } = await running;
            const note = noteOf(outcome);

            // Nothing is kept of a run whose approval was taken back meanwhile.
            if (this.options.approvals.get(folder) !== undefined) {
                remember(this.results, folder, note ?? `${SUBJECT} ran to the end.`);
                await this.keepLog(folder, output);
            }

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

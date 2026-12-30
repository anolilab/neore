import { lstat } from "node:fs/promises";

import { KEEP_MS } from "./checkpoints/prune";
import type { RetireReason } from "./retire-reasons";
import type { AcpView, AcpWorktree } from "./types";
import type { Inspection, RemoveResult } from "./worktree";
import { bringBack, inspectWorktree, removeWorktree, WORKTREE_PHRASES, WorktreeRefused } from "./worktree";
import { hasNoCommitOfItsOwn } from "./worktree-empty";
import type { WorktreeKeeps } from "./worktree-keeps";
import type { WorktreeLocks } from "./worktree-locks";
import { worktreeKey } from "./worktree-locks";
import { looseCommit } from "./worktree-loose";
import type { RegistryCore, Removal, RemovalOutcome, RemoveRegisteredOptions } from "./worktree-registry";
import { approvalOf, keptMessage, registeredWorktree, removeRegistered } from "./worktree-registry";
import type { WaitingReport, WorktreeReports } from "./worktree-reports";
import type { SaveRequest, WorktreeHead } from "./worktree-save";
import { headOf, SAVE_PHRASES, saveWork, WorktreeSaveRefused } from "./worktree-save";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long after its chat was archived or deleted a worktree is looked at for removal. */
export const CLEANUP_GRACE_MS = 7 * DAY_MS;

/** How long after a run nobody was there for its worktree may go by itself, and how long one stays that may hold a report of the run's. */
const RUN_REST_MS = DAY_MS;
const RUN_REPORT_MS = 7 * DAY_MS;

/** How often the cleanup asks again while the app is open (it also asks on launch and when a session ends). */
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** The most ids one question names: the core signs no more (`engine.rs`). */
const ASK_CHUNK = 50;

const REQUEST_TIMEOUT_MS = 10_000;

const STATES: ReadonlySet<string> = new Set(["active", "archived", "deleted", "unknown"]);

/** What the backend says of one worktree's chat. `since` is when it was archived or deleted, in epoch milliseconds. */
export interface Answer {
    since?: number;
    state: "active" | "archived" | "deleted" | "unknown";
}

/** What the sweep does with an answer, decided here and nowhere else: only `remove` leads to an attempt, and only a certain, old enough answer does. */
type Decision = "live" | "remove" | "unlinked" | "wait";

/**
 * `unknown` is never a reason to remove (the chat is not known, or not one chat): it is listed for the person. `archived` and `deleted` count only
 * with a time that is at least {@link CLEANUP_GRACE_MS} before `now`; a missing or future time waits.
 */
export const decide = (answer: Answer, now: number): Decision => {
    if (answer.state === "active") {
        return "live";
    }

    if (answer.state === "unknown") {
        return "unlinked";
    }

    return typeof answer.since === "number" && Number.isFinite(answer.since) && now - answer.since >= CLEANUP_GRACE_MS ? "remove" : "wait";
};

/** The part of the core the cleanup uses: the registry, and the signature of a question to the backend. */
interface SweepCore extends RegistryCore {
    signWorktreeState: (payload: string) => string;
}

export interface SweepOptions {
    core: () => SweepCore;
    deviceId: () => string | undefined;
    endpoint: URL;
    fetch?: typeof fetch;
    /** Deletes the file checkpoints of a worktree that is gone. Called inside the worktree's lock. */
    forgetCheckpoints?: (worktree: AcpWorktree) => Promise<void>;
    /** Whether a worktree holds no commit of its own (`worktree-empty.ts`). Tests swap it. */
    hasNoCommitOfItsOwn?: typeof hasNoCommitOfItsOwn;
    /** Reads the branch and the commit a worktree is on. Tests swap it. */
    head?: typeof headOf;
    /** Whether no other state of a worktree's files is kept than the one they are in (`checkpoints/`). Absent, no worktree goes for a run. Asked inside the worktree's lock. */
    holdsNothingElse?: (worktree: AcpWorktree) => Promise<boolean>;
    /** Looks at what a worktree holds. Tests swap it. */
    inspect?: typeof inspectWorktree;
    /** Whether a session or a commit works in the worktree now. Asked inside the worktree's lock. */
    inUse: (worktree: AcpWorktree) => boolean;
    /** Whether somebody wrote in the chat of a run's worktree and the registry does not say so. */
    isTaken?: (worktree: AcpWorktree) => boolean;
    keeps: Pick<WorktreeKeeps, "add" | "has" | "prune">;
    locks: WorktreeLocks;
    log?: (message: string) => void;
    /** The sweep's clock, which decides when a worktree is old enough. Tests and the development build's "run as of" move it; the time a request is signed with is always `Date.now()`. */
    now?: () => number;
    /** Told when a pass changed what the window shows (`view()`), so a window that read before the pass finished asks again. */
    onChange?: () => void;
    remove?: Removal;
    /** What the backend still has to be told of worktrees that are gone. */
    reports: Pick<WorktreeReports, "add" | "drop" | "waiting">;
    /** Commits the work of a worktree to its branch (`worktree-save.ts`). Tests swap it. */
    save?: (request: SaveRequest) => Promise<void>;
    /** Says what became of a removal that was begun before. Tests swap it. */
    settle?: RemoveRegisteredOptions["settle"];
}

/** One worktree the window lists under "kept" or "not linked to a thread". Never a path. */
export interface CleanupItem {
    branch: string;
    folderId: string;
    id: string;
    /** What a removal that stopped halfway left: there is nothing to keep or to commit. */
    isHalfRemoved?: true;
    /** For a kept one: what it holds or what stands in the way, in the fixed words of `worktree-registry.ts`. */
    message?: string;
}

export interface CleanupView {
    /** Held back for unsaved work or by something else in the way, and what a removal that stopped halfway left. */
    kept: CleanupItem[];
    /** The backend knows no single chat for them: nothing is removed for them unless the person says so. */
    unlinked: CleanupItem[];
}

/** Why the work of a worktree was not committed: a sentence for the window, and one word for a retire's answer (`acp_retire.rs`). */
interface NotSaved {
    message: string;
    reason: RetireReason;
}

const SAVE_REASONS = {
    commit_failed: "commit_refused",
    detached: "detached",
    elsewhere: "elsewhere",
    other: "commit_failed",
} as const satisfies Record<WorktreeSaveRefused["reason"], RetireReason>;

const notSaved = (error: unknown, inspection: Extract<Inspection, { status: "unsaved" }>): NotSaved => {
    if (!(error instanceof WorktreeSaveRefused)) {
        return { message: SAVE_PHRASES.other, reason: "commit_failed" };
    }

    // Git stages nothing at all where a repository of its own has no commit yet.
    return error.message === SAVE_PHRASES.other && inspection.repositories > 0
        ? { message: keptMessage(inspection), reason: "own_repository" }
        : { message: error.message, reason: SAVE_REASONS[error.reason] };
};

/** Whether anything is at this path. What cannot be looked at is taken to be gone from there: nothing is removed for it. */
const isThere = async (path: string): Promise<boolean> => {
    try {
        await lstat(path);

        return true;
    } catch {
        return false;
    }
};

/** What the backend is told of one worktree: kept, or removed and where its work is, when that was read. */
type Report = Partial<WorktreeHead> & { id: string; state: "kept" | "removed" };

/** What a retire found out on its way through the removal (`retire.ts`). */
export interface RetireFinding {
    /** Where the work is, once it is all committed. */
    head?: WorktreeHead;
    /** A commit made in it that is on no branch, with the reason that names it. */
    loose?: string;
    outcome: RemovalOutcome;
    /** Why it was refused, by the caller's own judgement or by the commit. */
    reason?: RetireReason;
    result?: RemoveResult;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The answers of a response body that are about the ids asked, with a known state and a usable time; anything else is no answer. */
const answersOf = (body: unknown, asked: ReadonlySet<string>): Map<string, Answer> => {
    const answers = new Map<string, Answer>();
    const list = isRecord(body) && Array.isArray(body.answers) ? (body.answers as unknown[]) : [];

    for (const entry of list) {
        const { id, since, state } = isRecord(entry) ? entry : {};

        if (typeof id !== "string" || typeof state !== "string") {
            continue;
        }

        if (!STATES.has(state) || !asked.has(id) || answers.has(id)) {
            continue;
        }

        if (since !== undefined && (typeof since !== "number" || !Number.isFinite(since))) {
            continue;
        }

        answers.set(id, { ...(since !== undefined && { since: since as number }), state: state as Answer["state"] });
    }

    return answers;
};

/** Waits for a promise whose own caller sees its failure: this one only needs it to be over. */
const settled = async (promise: Promise<unknown>): Promise<void> => {
    try {
        await promise;
    } catch {
        // Its caller has the error.
    }
};

/**
 * The cleanup of worktrees whose chat was archived or deleted. The backend says where each chat stands; THIS side decides, because only it can
 * see whether the folder holds unsaved work, and it removes only through the one removal path (`removeRegistered`: inside the worktree's lock,
 * only when nothing runs there, only when the inspection is clean, never with `--force`). Every doubt is a no: a question that is not answered
 * with a clean 200, an id the answer leaves out, `unknown`, a time that is not old enough, a worktree the person chose to keep.
 *
 * One run at a time. It is asked on launch, when a session ends and every {@link CLEANUP_INTERVAL_MS}; nothing is removed in between.
 */
export class WorktreeSweep {
    private readonly keptNow = new Map<string, CleanupItem>();

    private readonly unlinkedNow = new Map<string, CleanupItem>();

    /** The worktrees whose "kept" the backend was told, so a run that finds them kept again does not tell it again. */
    private readonly told = new Set<string>();

    private running: Promise<void> | undefined;

    private telling: Promise<void> | undefined;

    private timer: ReturnType<typeof setInterval> | undefined;

    public constructor(private readonly options: SweepOptions) {}

    /**
     * What the window shows now. Judged against the approvals as they are at this read, not as a pass found them: a row is listed only while its
     * worktree is registered and an agent is approved for its folder, and is there again as soon as one is.
     */
    public view(): CleanupView {
        const view = JSON.parse(this.options.core().acpView()) as AcpView;
        const listed = (items: ReadonlyMap<string, CleanupItem>): CleanupItem[] =>
            Array.from(items.values(), (item) => item).filter(
                ({ folderId, id }) => registeredWorktree(view, folderId, id) !== undefined && approvalOf(view, folderId) !== undefined,
            );

        return { kept: listed(this.keptNow), unlinked: listed(this.unlinkedNow) };
    }

    /** Asks now, then every {@link CLEANUP_INTERVAL_MS}. Call `stop` when the app quits. */
    public start(): void {
        this.stop();
        this.timer = setInterval(() => {
            // eslint-disable-next-line unicorn/prefer-await -- a timer callback; `runQuietly` never rejects
            this.runQuietly().catch(() => {});
        }, CLEANUP_INTERVAL_MS);
        this.timer.unref();
        // eslint-disable-next-line unicorn/prefer-await -- not awaited on purpose; `runQuietly` never rejects
        this.runQuietly().catch(() => {});
    }

    public stop(): void {
        if (this.timer === undefined) {
            return;
        }

        clearInterval(this.timer);
        this.timer = undefined;
    }

    /**
     * One pass over the registry. A pass that is already running answers for this call too, unless `asOf` asks for another clock: then it waits
     * for that one and runs again with it.
     */
    public async run(options: { asOf?: number } = {}): Promise<void> {
        const { running } = this;

        if (running !== undefined) {
            if (options.asOf === undefined) {
                await running;

                return;
            }

            await settled(running);
        }

        const shown = JSON.stringify(this.view());
        const pass = this.pass(options.asOf ?? this.now());

        this.running = pass;

        try {
            await pass;
        } finally {
            if (this.running === pass) {
                this.running = undefined;
            }

            if (JSON.stringify(this.view()) !== shown) {
                this.options.onChange?.();
            }
        }
    }

    /**
     * The window's Remove: the same path as the cleanup, so the backend is told what became of the worktree and a start waits for it. A worktree
     * that holds unsaved work is kept and says so.
     */
    public async removeNow(folderId: string, id: string): Promise<RemovalOutcome> {
        return await this.remove(folderId, id);
    }

    /**
     * Keeps a worktree: the person's word that it stays, whatever its chat does. Inside the worktree's lock, like a removal, so a removal that was
     * under way has ended (and the folder may be gone: then there is nothing to keep and it says so) or has not yet looked at the choice.
     */
    public async keep(folderId: string, id: string): Promise<void> {
        const key = worktreeKey(folderId, id);

        await this.options.locks.run(key, async () => {
            if (registeredWorktree(JSON.parse(this.options.core().acpView()) as AcpView, folderId, id) === undefined) {
                throw new Error("That worktree is not registered any more, so there is nothing to keep.");
            }

            await this.options.keeps.add(folderId, id);
            this.keptNow.delete(key);
            this.unlinkedNow.delete(key);
        });
    }

    /**
     * Commits what the worktree holds to its own branch (the repository's hooks run, nothing is pushed) and then removes it through the same path as
     * the cleanup, which looks again and keeps it if anything is left (a file git ignores). A failed commit leaves the folder as it was. All of it
     * inside the worktree's lock.
     */
    public async commitAndRemove(folderId: string, id: string): Promise<RemovalOutcome> {
        return await this.remove(folderId, id, {
            before: async (worktree, folderPath) => {
                const refused = await this.save(worktree, folderPath);

                return refused?.message;
            },
        });
    }

    /**
     * Does {@link commitAndRemove} for a chat another one was kept over (`retire.ts`). `prepare` ends the chat's agent, inside the lock; `mayGoOn` is asked again before
     * the commit, after it, and right before git deletes, and its word ends it there. The branch and the commit the work is on are read before the folder goes.
     */
    public async retire(
        folderId: string,
        id: string,
        steps: { mayGoOn: () => RetireReason | undefined; prepare: (worktree: AcpWorktree) => Promise<RetireReason | undefined>; signal: AbortSignal },
    ): Promise<RetireFinding> {
        const found: Omit<RetireFinding, "outcome"> = {};
        const outcome = await this.remove(folderId, id, {
            before: async (worktree, folderPath) => {
                found.reason = steps.mayGoOn();

                if (found.reason === undefined) {
                    Object.assign(found, await this.secure(worktree, folderPath, steps.signal));
                    // Committing can take minutes.
                    found.reason ??= steps.mayGoOn();
                }

                return found.reason;
            },
            prepare: async (worktree) => {
                found.reason = await steps.prepare(worktree);

                return found.reason;
            },
            remove: async (request) => {
                found.result = await (this.options.remove ?? removeWorktree)({
                    ...request,
                    // The look before it can take minutes: asked once more right before git deletes, while nothing is marked or gone.
                    onBegin: () => {
                        found.reason = steps.mayGoOn();

                        if (found.reason !== undefined) {
                            throw new WorktreeRefused("cancelled");
                        }

                        request.onBegin?.();
                    },
                });

                return found.result;
            },
            work: () => found.head,
        });

        return { ...found, outcome };
    }

    /**
     * Tells the backend again what it has not taken of worktrees that are gone: with each pass, and whenever a call of the backend's shows that it can be reached. Ends
     * at the first that gets no answer. Never inside a worktree's lock: each one is told under its own, so none is told of a worktree that is being made again.
     */
    public async tellWaiting(): Promise<void> {
        this.telling ??= (async () => {
            try {
                const waiting = await this.options.reports.waiting(Date.now());

                for (const report of waiting) {
                    // eslint-disable-next-line no-await-in-loop -- in turn: the backend's budget is per device
                    const isAnswered = await this.options.locks.run(worktreeKey(report.folderId, report.id), async () => await this.tell(report));

                    if (!isAnswered) {
                        return;
                    }
                }
            } catch (error) {
                this.log(`[neore-desktop] what became of a worktree could not be told: ${error instanceof Error ? error.message : String(error)}`);
            } finally {
                this.telling = undefined;
            }
        })();

        await this.telling;
    }

    /** One pass that never rejects: a failure is logged. */
    public async runQuietly(): Promise<void> {
        try {
            await this.run();
        } catch (error) {
            this.log(`[neore-desktop] the worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** The one removal path, for the cleanup, the window's Remove and "commit and remove": inside the worktree's lock, with `before` run once nothing works there. */
    private async remove(
        folderId: string,
        id: string,
        {
            automatic = false,
            isQuiet = false,
            remove = this.options.remove,
            ...options
        }: Pick<RemoveRegisteredOptions, "before" | "onlySettle" | "prepare" | "remove" | "work"> & {
            automatic?: boolean;
            /** One that stays is told nobody: the window lists what is left over, and this is not. */
            isQuiet?: boolean;
        } = {},
    ): Promise<RemovalOutcome> {
        return await removeRegistered(this.options.core(), folderId, id, {
            after: async (outcome, worktree) => {
                if (isQuiet && (outcome.status === "blocked" || outcome.status === "kept")) {
                    return;
                }

                await this.settle(worktree, outcome);
                this.record(worktreeKey(folderId, id), worktree, outcome);
            },
            ...options,
            gone: async (worktree, outcome) => {
                const deviceId = this.options.deviceId();
                // A folder that was gone before was cleaned up by the removal that wrote this down, and nothing can have come after it.
                const work = options.work?.() ?? (outcome.status === "missing" ? worktree.work : undefined);

                if (deviceId !== undefined) {
                    await this.options.reports.add({ at: Date.now(), deviceId, folderId, id, ...work });
                }
            },
            // Only the cleanup honours a Keep: the person's own Remove or "commit and remove" is a later word than the Keep.
            ...(automatic && { kept: async (worktree: AcpWorktree) => await this.options.keeps.has(worktree.folderId, worktree.id) }),
            locks: this.options.locks,
            ...(remove !== undefined && { remove }),
            running: this.options.inUse,
            ...(this.options.settle !== undefined && { settle: this.options.settle }),
        });
    }

    /**
     * Takes away the worktrees of runs nobody was there for that nobody will miss: nobody else ever wrote in the chat, its agent has ended, a day has passed since the run
     * was last at work, and nothing is in it: no change, no file git does not know or ignores, no commit of its own, and no other state of its files in the checkpoints. A
     * file newer than the run in a folder that a tool makes again can be the run's own report, so it keeps the worktree for a week. No agent is ended for it. Any doubt
     * keeps it, without a word: the chat is there, so the folder is no leftover, and the next message makes it again from its branch.
     */
    private async clearRuns(now: number): Promise<void> {
        const { worktrees = [] } = JSON.parse(this.options.core().acpView()) as AcpView;

        const runs = worktrees.filter((worktree) => this.mayClear(worktree, now));

        for (const { folderId, id } of runs) {
            try {
                // eslint-disable-next-line no-await-in-loop -- one worktree at a time, as in a pass
                await this.clearRun(folderId, id, now);
            } catch (error) {
                this.log(`[neore-desktop] a run's worktree was not looked at: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    private async clearRun(folderId: string, id: string, now: number): Promise<void> {
        await this.remove(folderId, id, {
            automatic: true,
            before: async (worktree, folderPath) =>
                this.mayClear(worktree, now) && (await this.isEmpty(worktree, folderPath, now)) && this.mayClear(worktree, now) ? undefined : "It is not certain that nobody misses it.",
            isQuiet: true,
        });
    }

    /** Whether this is the worktree of a run that is long over, by what is known without a look at its files. */
    private mayClear(worktree: AcpWorktree, now: number): boolean {
        const { removing, unattended } = worktree;

        return unattended !== undefined && removing !== true && now - unattended.aliveAt >= RUN_REST_MS && !this.options.inUse(worktree) && this.options.isTaken?.(worktree) !== true;
    }

    /** Whether nothing would be lost, or missed, without this worktree of a run. Fails closed. */
    private async isEmpty(worktree: AcpWorktree, folderPath: string, now: number): Promise<boolean> {
        const { containerDev, containerIno, createdAt, id, path, unattended } = worktree;

        if (unattended === undefined) {
            return false;
        }

        const request = { container: { dev: containerDev, ino: containerIno }, folderPath, id };

        try {
            await bringBack(request);
        } catch {
            return false;
        }

        const inspection = await (this.options.inspect ?? inspectWorktree)({ ...request, since: unattended.beganAt ?? createdAt });

        // Somebody deleted the folder by hand, which can have been a mistake. Its place comes back with the end of its checkpoints, which are the way to get the work back.
        if (inspection.status === "missing") {
            return now - unattended.aliveAt >= KEEP_MS;
        }

        if (inspection.status !== "clean" || (inspection.hasNewer === true && now - unattended.aliveAt < RUN_REPORT_MS)) {
            return false;
        }

        try {
            const isWithoutCommit = await (this.options.hasNoCommitOfItsOwn ?? hasNoCommitOfItsOwn)({ folderPath, worktreePath: path });

            return isWithoutCommit && (await this.options.holdsNothingElse?.(worktree)) === true;
        } catch {
            return false;
        }
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }

    private log(message: string): void {
        this.options.log?.(message);
    }

    /** Has all the work of the worktree on a branch, and finds out which. With the reason when it is not, or when the folder is not where it was made. */
    private async secure(worktree: AcpWorktree, folderPath: string, signal: AbortSignal): Promise<Pick<RetireFinding, "head" | "loose" | "reason">> {
        if (!(await isThere(worktree.path))) {
            // A removal that was begun had looked and deleted it. Any other folder was moved away, with whatever it holds.
            return worktree.removing === true ? {} : { reason: "not_there" };
        }

        const unsaved = await this.save(worktree, folderPath, signal);

        if (unsaved !== undefined) {
            return { reason: unsaved.reason };
        }

        const request = { folderPath, worktreePath: worktree.path };

        try {
            const head = await (this.options.head ?? headOf)(request);

            const loose = await looseCommit(request);

            return loose === undefined ? { head } : { head, loose, reason: "loose_commits" };
        } catch (error) {
            return { reason: error instanceof WorktreeSaveRefused && error.reason !== "other" ? SAVE_REASONS[error.reason] : "unreadable" };
        }
    }

    /** Commits the unsaved work of one worktree, when it holds any. Why it was not, or `undefined` when the folder is ready to be removed. */
    private async save(worktree: AcpWorktree, folderPath: string, signal?: AbortSignal): Promise<NotSaved | undefined> {
        const request = { container: { dev: worktree.containerDev, ino: worktree.containerIno }, folderPath, id: worktree.id };

        try {
            await bringBack(request);
        } catch (error) {
            return { message: error instanceof WorktreeRefused ? error.message : WORKTREE_PHRASES.git_failed, reason: "unreadable" };
        }

        const inspection = await (this.options.inspect ?? inspectWorktree)(request);

        if (inspection.status === "unreadable") {
            return { message: keptMessage(inspection), reason: "unreadable" };
        }

        if (inspection.status !== "unsaved") {
            return undefined;
        }

        if (inspection.inProgress) {
            return { message: "A merge, rebase or similar is in progress in that worktree. Finish or abort it first.", reason: "in_progress" };
        }

        try {
            await (this.options.save ?? saveWork)({ branch: worktree.branch, folderPath, ...(signal !== undefined && { signal }), worktreePath: worktree.path });
        } catch (error) {
            return notSaved(error, inspection);
        }

        return undefined;
    }

    private async pass(now: number): Promise<void> {
        const core = this.options.core();
        const view = JSON.parse(core.acpView()) as AcpView;
        const worktrees = view.worktrees ?? [];
        const registered = new Set(worktrees.map((worktree) => worktreeKey(worktree.folderId, worktree.id)));

        // A folder whose approval went with an agent's update keeps its worktrees registered, and the person's Keep with them. Until it is
        // approved again nothing there is this app's to touch.
        const approved = worktrees.filter((worktree) => approvalOf(view, worktree.folderId) !== undefined);

        await this.options.keeps.prune(registered);
        this.forgetGone(registered);

        // What became of a removal that was begun comes first: a worktree that is whole is judged like any other below, by its chat and the person's Keep.
        const begun = approved.filter(({ removing }) => removing === true);

        for (const { folderId, id } of begun) {
            this.keptNow.delete(worktreeKey(folderId, id));
            // eslint-disable-next-line no-await-in-loop -- one worktree at a time, as below
            await this.remove(folderId, id, { onlySettle: true });
        }

        await this.tellWaiting();

        const after = JSON.parse(core.acpView()) as AcpView;
        const waiting = approved.filter(({ folderId, id }) => {
            const known = registeredWorktree(after, folderId, id);

            return known !== undefined && known.removing !== true;
        });
        const answers = await this.ask([...new Set(waiting.map((worktree) => worktree.id))]);

        if (answers === undefined) {
            return;
        }

        for (const worktree of waiting) {
            // eslint-disable-next-line no-await-in-loop -- one worktree at a time: each removal is a git run in a folder of the person's
            await this.consider(worktree, answers.get(worktree.id), now);
        }

        await this.clearRuns(now);
    }

    /** What to do about one worktree, given the backend's answer for it. No answer: nothing is decided, and what the window showed stays as it was. */
    private async consider(worktree: AcpWorktree, answer: Answer | undefined, now: number): Promise<void> {
        if (answer === undefined) {
            return;
        }

        const key = worktreeKey(worktree.folderId, worktree.id);

        if (await this.options.keeps.has(worktree.folderId, worktree.id)) {
            this.keptNow.delete(key);
            this.unlinkedNow.delete(key);

            return;
        }

        const decision = decide(answer, now);

        if (decision !== "unlinked") {
            this.unlinkedNow.delete(key);
        }

        switch (decision) {
            case "live": {
                this.keptNow.delete(key);
                this.told.delete(key);
                break;
            }
            case "remove": {
                await this.remove(worktree.folderId, worktree.id, { automatic: true });
                break;
            }
            case "unlinked": {
                this.keptNow.delete(key);
                this.unlinkedNow.set(key, { branch: worktree.branch, folderId: worktree.folderId, id: worktree.id });
                break;
            }
            default: {
                // Not old enough yet: nothing changes.
                break;
            }
        }
    }

    /** Drops what the window shows of worktrees that are no longer registered. */
    private forgetGone(registered: ReadonlySet<string>): void {
        for (const map of [this.keptNow, this.unlinkedNow]) {
            for (const key of map.keys()) {
                if (!registered.has(key)) {
                    map.delete(key);
                }
            }
        }

        for (const key of this.told) {
            if (!registered.has(key)) {
                this.told.delete(key);
            }
        }
    }

    /** What the window and the backend are told once a removal has an outcome. Runs inside the worktree's lock. */
    private async settle(worktree: AcpWorktree, outcome: RemovalOutcome): Promise<void> {
        const key = worktreeKey(worktree.folderId, worktree.id);

        if (outcome.status === "removed" || outcome.status === "missing") {
            this.told.delete(key);

            try {
                await this.options.forgetCheckpoints?.(worktree);
            } catch (error) {
                // The next look at the stores finds it: nothing is where its worktree was.
                this.log(`[neore-desktop] the checkpoints of a removed worktree could not be deleted: ${error instanceof Error ? error.message : String(error)}`);
            }

            const reports = await this.options.reports.waiting(Date.now());
            const report = reports.find(({ id }) => id === worktree.id);

            if (report !== undefined) {
                await this.tell(report);
            }
        } else if (outcome.status === "kept" && !this.told.has(key) && (await this.report({ id: worktree.id, state: "kept" })) === "taken") {
            // Only once the backend has it: a report that did not get through is made again by the next pass.
            this.told.add(key);
        }
    }

    private record(key: string, worktree: AcpWorktree, outcome: RemovalOutcome): void {
        const item = { branch: worktree.branch, folderId: worktree.folderId, id: worktree.id };

        if (outcome.status === "stopped") {
            this.unlinkedNow.delete(key);
            this.keptNow.set(key, { ...item, isHalfRemoved: true, message: outcome.message });
        } else if (outcome.status === "blocked" || outcome.status === "kept") {
            this.keptNow.set(key, { ...item, message: outcome.message });
        } else if (outcome.status !== "refused") {
            this.keptNow.delete(key);
            this.unlinkedNow.delete(key);
        }
    }

    /** Asks the backend about these ids, fifty at a time. `undefined` when the pairing is missing; an id whose chunk was not answered cleanly is left out. */
    private async ask(ids: string[]): Promise<Map<string, Answer> | undefined> {
        const deviceId = this.options.deviceId();

        if (deviceId === undefined || ids.length === 0) {
            return undefined;
        }

        const answers = new Map<string, Answer>();

        for (let start = 0; start < ids.length; start += ASK_CHUNK) {
            const chunk = ids.slice(start, start + ASK_CHUNK);
            // eslint-disable-next-line no-await-in-loop -- in turn: the backend's budget is per device
            const { body } = await this.post(deviceId, { ids: chunk });
            const read = answersOf(body, new Set(chunk));

            for (const [id, answer] of read) {
                answers.set(id, answer);
            }
        }

        return answers;
    }

    /** One signed request to the worktree route: the JSON body of a 200, or whether anything answered at all; nothing here throws. */
    private async post(deviceId: string, fields: { ids: string[] } | { outcomes: Report[] }): Promise<{ body?: unknown; status?: number }> {
        try {
            // The signed time is the real one, whatever the cleanup's own clock says: the backend refuses a stale or future request.
            const payload = JSON.stringify({ deviceId, issuedAt: Date.now(), kind: "worktree_state", v: 1, ...fields });
            const response = await (this.options.fetch ?? fetch)(this.options.endpoint, {
                body: JSON.stringify({ payload, signature: this.options.core().signWorktreeState(payload) }),
                headers: { "content-type": "application/json" },
                method: "POST",
                // The signed body goes to the configured endpoint only: a redirect would resend it elsewhere.
                redirect: "error",
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });

            if (response.status !== 200) {
                await response.body?.cancel();
                this.log(`[neore-desktop] the worktree question was not answered (${String(response.status)})`);

                return { status: response.status };
            }

            return { body: await response.json(), status: 200 };
        } catch (error) {
            this.log(`[neore-desktop] the worktree question failed: ${error instanceof Error ? error.message : String(error)}`);

            return {};
        }
    }

    /** Whether the backend took it, refused it as it is, or gave no answer that says so. */
    private async report(outcome: Report): Promise<"refused" | "taken" | "unanswered"> {
        const deviceId = this.options.deviceId();

        if (deviceId === undefined) {
            return "unanswered";
        }

        const { body, status = 0 } = await this.post(deviceId, { outcomes: [outcome] });

        if (body !== undefined) {
            return "taken";
        }

        return status !== 429 && status >= 400 && status < 500 ? "refused" : "unanswered";
    }

    /** Tells one removal, inside its worktree's lock, and forgets it once the backend has it. Whether the next one is worth a try. */
    private async tell({ at, branch, commit, deviceId, folderId, id }: WaitingReport): Promise<boolean> {
        const current = this.options.deviceId();

        if (current === undefined) {
            return false;
        }

        // Made again since: it is not gone any more, and its start has told so. Of another pairing: the backend knows this computer by another name now.
        const view = JSON.parse(this.options.core().acpView()) as AcpView;
        const own = registeredWorktree(view, folderId, id);
        const isMadeAgain =
            (own !== undefined && own.removing !== true) ||
            view.worktrees?.some((worktree) => worktree.removing !== true && worktree.id === id && worktree.createdAt > at) === true;

        if (deviceId !== current || isMadeAgain) {
            await this.options.reports.drop({ at, id });

            return true;
        }

        const answer = await this.report({ id, state: "removed", ...(branch !== undefined && commit !== undefined && { branch, commit }) });

        if (answer === "taken") {
            await this.options.reports.drop({ at, id });
        }

        return answer !== "unanswered";
    }
}

import { runGitCommand } from "../commit";
import type { Enumeration, MoveEntry } from "./enumerate";
import { byRaw, enumerateFolder, gitIn, requireMovableRepo, requireNoLossyFilter } from "./enumerate";
import type { MoveEnvironment } from "./environment";
import { fingerprintOf } from "./fingerprint";
import { asStopped, stopFor } from "./stop";
import type { MoveCounts, MovePlan, MoveRequest, MoveRow, MoveTotals } from "./types";
import { MoveRefused } from "./types";

/** The signed document's bound (`LIST_MAX_BYTES` and `LIST_MAX_PATHS` in `acp_move.rs`, which `apply.test.ts` reads). */
export const MOVE_LIST_MAX_BYTES = 16 * 1024;
const MOVE_LIST_MAX_ROWS = 200;

/** What the folder holds now, and the token that stands for it. */
interface Inspection extends Enumeration {
    token: string;
}

/**
 * The checks every move starts with and the listing of the folder: on a platform whose writer exists, for a session that may move, in a plain
 * repository in no half-finished state. Reads only.
 */
export const inspectFolder = async (request: MoveRequest, env: MoveEnvironment, signal: AbortSignal | undefined, judgeSession = true): Promise<Inspection> => {
    if ((env.platform ?? process.platform) === "win32") {
        throw new MoveRefused("unsupported_platform");
    }

    // An apply holds the session first, and a held session reads as busy: it judged the session itself.
    const blocker = judgeSession ? env.sessions.blocker(request.sessionId) : undefined;

    if (blocker !== undefined) {
        throw new MoveRefused(blocker);
    }

    if (env.sessions.threadOf(request.sessionId) === undefined) {
        throw new MoveRefused("no_thread");
    }

    const run = gitIn(request.folderPath, env.git ?? runGitCommand, signal);

    await requireMovableRepo(run, request.folderPath);
    await requireNoLossyFilter(run);

    const listing = await enumerateFolder({ folder: request.folderPath, isSecret: env.isSecret, run });

    return { ...listing, token: fingerprintOf(listing.head, listing.entries) };
};

const none = (): MoveCounts => {
    return { changed: 0, deleted: 0, new: 0 };
};

/** Every file of the move by what becomes of it, the ones no row names included, and the ignored names `omitted` beyond those the listing kept. */
export const totalsOf = (entries: ReadonlyArray<MoveEntry>, omitted = 0): MoveTotals => {
    const totals: MoveTotals = { copied: none(), stays: none() };

    for (const entry of entries) {
        totals[entry.fate][entry.change] += 1;
    }

    totals.stays.new += omitted;

    return totals;
};

const rowOf = (entry: MoveEntry): MoveRow => {
    return { change: entry.change, fate: entry.fate, path: entry.text as string, ...(entry.why !== undefined && { why: entry.why }) };
};

/** The stays a person must see before the rest: a credential, a hidden edit, a submodule, a nested repository, a hard link, what is not a file. */
const mattersMore = (entry: MoveEntry): boolean => entry.fate === "stays" && entry.why !== "ignored";

/**
 * The plan's document: what stays and matters first, then the files that are copied, then the ignored ones, each group by name, as many as fit in 200
 * rows and 16 KiB (the totals count them all, and `more` says some are left out, so the 200-row cap never hides what matters). A file whose name is not
 * one a signed list can hold is counted in `unnamed`.
 */
const documentOf = (entries: ReadonlyArray<MoveEntry>, omitted: number, rest: Pick<MovePlan, "hooks" | "terminals" | "token">): MovePlan => {
    const named = entries.filter((entry) => entry.text !== undefined);
    const ordered = [...named.filter((entry) => mattersMore(entry)).toSorted(byRaw), ...named.filter((entry) => entry.fate === "copied").toSorted(byRaw), ...named.filter((entry) => entry.why === "ignored").toSorted(byRaw)];
    const plan: MovePlan = { ...rest, more: false, phrase: "planned", rows: [], totals: totalsOf(entries, omitted), unnamed: entries.length - named.length };

    for (const entry of ordered) {
        const candidate: MovePlan = { ...plan, rows: [...plan.rows, rowOf(entry)] };

        if (candidate.rows.length > MOVE_LIST_MAX_ROWS || Buffer.byteLength(JSON.stringify(candidate)) > MOVE_LIST_MAX_BYTES) {
            plan.more = true;

            break;
        }

        plan.rows = candidate.rows;
    }

    // Ignored names the listing did not keep are in the totals and in no row.
    plan.more ||= omitted > 0;

    return plan;
};

/** `plan`: reads the folder and answers with the files that would move. Writes nothing and holds nothing; it ends with the call's deadline, an unpair, a withdrawn approval or a closed session. */
export const planMove = async (request: MoveRequest, env: MoveEnvironment, expiresAt: number): Promise<MovePlan> => {
    const run = env.run(request.folderPath);

    if (run === undefined) {
        throw new MoveRefused("work_running");
    }

    const stop = stopFor(env, expiresAt, request.sessionId);

    stop.attach(run);

    try {
        stop.check();

        const found = await inspectFolder(request, env, stop.signal);

        stop.check();

        return documentOf(found.entries, found.omitted, {
            hooks: env.approvedHooks(request.agentKey, request.folderPath),
            terminals: env.sessions.terminals(request.sessionId),
            token: found.token,
        });
    } catch (error) {
        throw asStopped(error, stop);
    } finally {
        stop.dispose();
        run.end();
    }
};

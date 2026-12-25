import { runGitCommand } from "../commit";
import type { Enumeration, MoveEntry } from "./enumerate";
import { byRaw, enumerateFolder, gitIn, requireMovableRepo, requireNoLossyFilter } from "./enumerate";
import type { MoveEnvironment } from "./environment";
import { fingerprintOf } from "./fingerprint";
import { asStopped, stopFor } from "./stop";
import type { MoveCounts, MovePlan, MoveRequest, MoveRow, MoveTotals, MoveWhy } from "./types";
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
export const totalsOf = (entries: ReadonlyArray<Pick<MoveEntry, "change" | "fate">>, omitted = 0): MoveTotals => {
    const totals: MoveTotals = { copied: none(), stays: none() };

    for (const entry of entries) {
        totals[entry.fate][entry.change] += 1;
    }

    totals.stays.new += omitted;

    return totals;
};

/** What a list needs of an entry; a handoff's entries have reasons of their own. */
interface ListedEntry<Why extends string> extends Pick<MoveEntry, "change" | "fate" | "raw" | "text"> {
    why?: "ignored" | Why;
}

interface Listed<Why extends string> {
    more: boolean;
    rows: (Omit<MoveRow, "why"> & { why?: "ignored" | Why })[];
    totals: MoveTotals;
    unnamed: number;
}

/**
 * A plan's list: what stays and matters first (everything but the ignored: a credential, a hidden edit, a submodule...), then the files that are copied, then
 * the ignored ones, each group by name, as many as fit in 200 rows and 16 KiB beside `rest` (the totals count them all, and `more` says some are left out,
 * so the 200-row cap never hides what matters). A file whose name is not one a signed list can hold is counted in `unnamed`.
 */
export const listOf = <Why extends string>(entries: ReadonlyArray<ListedEntry<Why>>, omitted: number, rest: object): Listed<Why> => {
    const named = entries.filter((entry) => entry.text !== undefined).toSorted(byRaw);
    const ordered = [...named.filter((entry) => entry.fate === "stays" && entry.why !== "ignored"), ...named.filter((entry) => entry.fate === "copied"), ...named.filter((entry) => entry.why === "ignored")];
    const list: Listed<Why> = { more: false, rows: [], totals: totalsOf(entries, omitted), unnamed: entries.length - named.length };

    for (const { change, fate, text, why } of ordered) {
        const rows = [...list.rows, { change, fate, path: text as string, ...(why !== undefined && { why }) }];

        if (rows.length > MOVE_LIST_MAX_ROWS || Buffer.byteLength(JSON.stringify({ ...rest, ...list, rows })) > MOVE_LIST_MAX_BYTES) {
            list.more = true;

            break;
        }

        list.rows = rows;
    }

    // Ignored names the listing did not keep are in the totals and in no row.
    list.more ||= omitted > 0;

    return list;
};

const documentOf = (entries: ReadonlyArray<MoveEntry>, omitted: number, rest: Pick<MovePlan, "hooks" | "terminals" | "token">): MovePlan => {
    const document = { ...rest, phrase: "planned" as const };

    return { ...document, ...listOf<MoveWhy>(entries, omitted, document) };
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

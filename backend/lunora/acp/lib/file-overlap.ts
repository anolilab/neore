/**
 * Two of one person's chats changing the same file in the same folder of the same computer, so that one agent's work may overwrite the other's. Judged
 * after a turn ends, in a mutation of its own, and written on both chats' sessions; it blocks nothing. Only a turn's own summary names files
 * (`turn_end.summary`), so a change is known when its turn ends, never mid-turn, and a write the agent does not report (a terminal command) is never seen.
 *
 * "The same folder" is the folder itself: a chat in a worktree writes nowhere another chat does, so it is neither recorded nor compared.
 */
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { sha256Hex } from "../../lib/crypto";
import { logger } from "../../lib/logger";
import { patchRow } from "../../lib/patch";
import { runAfterOnShard } from "../../lib/shard-scheduler";
import { isThreadLocked } from "../../lib/thread-lock";
import type { vFileOverlapView } from "../validators";
import { HOST_TURN_MAX_MS } from "./constants";
import { sessionOfThread } from "./sessions";
import { liveHostStream } from "./waiting-requests";

type Session = Doc<"acpSessions">;
type Warning = NonNullable<Session["fileOverlaps"]>[number];

/** How long before this turn began the other chat's change may be and still count as done at the same time. */
export const OVERLAP_CLOSE_MS = 30 * 60_000;
/** How long a warning is shown after the turn that raised it. */
export const OVERLAP_SHOWN_MS = 60 * 60_000;
/** How long a change is remembered: as long as a turn may run, so a chat that still works is still compared with what it changed. */
const REMEMBERED_MS = HOST_TURN_MAX_MS;
const FILES_REMEMBERED = 200;
/** The person's sessions with a remembered change that one turn's end reads. */
const SESSIONS_READ = 50;
/** The warnings a chat holds, so also the other chats one turn's end warns. */
const WARNINGS_KEPT = 3;
const FILES_NAMED = 20;

const runsInFolder = (session: Pick<Session, "worktreeId" | "worktreeState">): boolean =>
    session.worktreeId === undefined || session.worktreeState === "failed";

const isSameFolder = (a: Session, b: Session): boolean => a.deviceId === b.deviceId && a.folderId === b.folderId && runsInFolder(b);

const hashOf = async (path: string): Promise<string> => {
    const digest = await sha256Hex(path);

    return digest.slice(0, 16);
};

/** The warnings with one about `warning.threadId` added or brought up to date, newest first: its files join the ones already named for that chat. */
const withWarning = (warnings: ReadonlyArray<Warning> | undefined, warning: Warning, now: number): Warning[] => {
    const live = (warnings ?? []).filter((entry) => entry.until > now);
    const before = live.find((entry) => entry.threadId === warning.threadId);
    const files = [...new Set([...warning.files, ...(before?.files ?? [])])].slice(0, FILES_NAMED);

    return [{ ...warning, files }, ...live.filter((entry) => entry.threadId !== warning.threadId)].slice(0, WARNINGS_KEPT);
};

/** The paths among `hashes` that another chat changed, and when each did it last. A chat has a session per agent it was switched to, so all are read. */
const sharedWithOthers = (sessions: ReadonlyArray<Session>, own: Session, hashes: ReadonlyMap<string, string>, since: number) => {
    const others = new Map<Id<"threads">, Map<string, number>>();

    for (const other of sessions) {
        if (other.threadId === own.threadId || !isSameFolder(own, other)) {
            continue;
        }

        const theirs = (other.changedFiles ?? []).filter(({ at, hash }) => at > since && hashes.has(hash));

        for (const { at, hash } of theirs) {
            const shared = others.get(other.threadId) ?? new Map<string, number>();

            shared.set(hash, Math.max(at, shared.get(hash) ?? 0));
            others.set(other.threadId, shared);
        }
    }

    return others;
};

/**
 * Queues {@link noteChangedFiles} for the turn of `stream`, which has just ended. A job of its own, so that nothing it reads or writes can cost the turn
 * its reply or spend the ending transaction's read budget. A turn that changed nothing, or ran in a worktree, queues nothing.
 */
export const scheduleChangedFiles = async (
    ctx: MutationCtx,
    stream: Pick<Doc<"persistentStreams">, "_creationTime" | "threadId">,
    files: ReadonlyArray<{ path: string }> | undefined,
    now: number,
): Promise<void> => {
    if (files === undefined || files.length === 0) {
        return;
    }

    try {
        const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

        if (!session || !runsInFolder(session)) {
            return;
        }

        const turn = { endedAt: now, paths: files.map(({ path }) => path), sessionId: session._id, startedAt: stream._creationTime };

        await runAfterOnShard(ctx.scheduler, 0, internal.acp.file_overlap.recordChangedFiles, turn, session.userId);
    } catch (error) {
        logger.warn("acp: the changed files of a turn were not queued", {
            error: error instanceof Error ? error.message : String(error),
            threadId: stream.threadId,
        });
    }
};

/**
 * Records what a turn of `sessionId` changed and warns this chat and any other that changed one of the same files in the same folder: at most
 * {@link OVERLAP_CLOSE_MS} before the turn began and not before this chat existed, or at any remembered time when that chat is working right now. Reads
 * the session, its chat, at most {@link SESSIONS_READ} sessions with a recent change and the chats among them that share a file.
 */
export const noteChangedFiles = async (
    ctx: MutationCtx,
    { endedAt, paths: changed, sessionId, startedAt }: { endedAt: number; paths: string[]; sessionId: Id<"acpSessions">; startedAt: number },
): Promise<void> => {
    const session = await ctx.db.get("acpSessions", sessionId);
    const thread = session ? await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: session.userId } }) : null;

    // A temporary chat is in no list, so no other chat could name it.
    if (!session || !thread || thread.deleted === true || thread.isTemporary === true) {
        return;
    }

    const { threadId } = session;
    const paths = new Map(await Promise.all(changed.map(async (path) => [await hashOf(path), path] as const)));
    const since = endedAt - REMEMBERED_MS;
    const changedFiles = [
        ...Array.from(paths.keys(), (hash) => {
            return { at: endedAt, hash };
        }),
        ...(session.changedFiles ?? []).filter((file) => file.at > since && !paths.has(file.hash)),
    ].slice(0, FILES_REMEMBERED);

    const { page } = await ctx.db.acpSessions.findMany({
        limit: SESSIONS_READ,
        orderBy: [{ changedAt: "desc" }],
        where: { changedAt: { gt: since }, userId: session.userId },
    });

    if (page.length >= SESSIONS_READ) {
        ctx.log.event("acp.changed_sessions_full", { sessions: page.length });
    }

    // A change made before this chat existed was there to read: taking a file over from an earlier chat overwrites nothing.
    const closeSince = Math.max(startedAt - OVERLAP_CLOSE_MS, thread._creationTime);
    const until = endedAt + OVERLAP_SHOWN_MS;
    let warnings = (session.fileOverlaps ?? []).filter((warning) => warning.until > endedAt);
    let warned = 0;

    for (const [otherId, shared] of sharedWithOthers(page, session, paths, since)) {
        if (warned >= WARNINGS_KEPT) {
            break;
        }

        const otherThread = await ctx.db.threads.findFirst({ where: { _id: otherId, userId: session.userId } });
        const other = await sessionOfThread(ctx, otherId);

        // A chat that has since gone to a worktree or another computer can no longer write here.
        if (!otherThread || otherThread.deleted === true || otherThread.isTemporary === true || !other || !isSameFolder(session, other)) {
            continue;
        }

        let hashes = [...shared].filter(([, at]) => at >= closeSince).map(([hash]) => hash);

        if (hashes.length < shared.size && (await liveHostStream(ctx, otherId))) {
            hashes = [...shared.keys()];
        }

        if (hashes.length === 0) {
            continue;
        }

        const named = { files: hashes.map((hash) => paths.get(hash) as string).slice(0, FILES_NAMED), until };

        warned += 1;
        warnings = withWarning(warnings, { ...named, threadId: otherId }, endedAt);
        await patchRow(ctx.db, "acpSessions", other, { fileOverlaps: withWarning(other.fileOverlaps, { ...named, threadId }, endedAt) });
    }

    // Warnings whose time is over are taken off the row here, the next time this chat records a change.
    await patchRow(ctx.db, "acpSessions", session, { changedAt: endedAt, changedFiles, fileOverlaps: warnings.length > 0 ? warnings : undefined });
};

/**
 * The warnings of a chat's session as its owner is shown them. A deleted or temporary other chat is left out and a locked one is not named; a chat that is
 * locked itself shows none, since the file names are its content and this read asks for no unlock proof.
 */
export const fileOverlapsOf = async (ctx: Pick<QueryCtx, "db" | "now">, session: Session, userId: string): Promise<Infer<typeof vFileOverlapView>[]> => {
    const live = (session.fileOverlaps ?? []).filter((warning) => warning.until > ctx.now);
    const own = live.length === 0 ? null : await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId } });

    if (!own || isThreadLocked(own)) {
        return [];
    }

    const views = await Promise.all(
        live.map(async ({ files, threadId, until }) => {
            const other = await ctx.db.threads.findFirst({ where: { _id: threadId, userId } });

            if (!other || other.deleted === true || other.isTemporary === true) {
                return undefined;
            }

            return {
                files,
                threadId: String(threadId),
                until,
                ...(isThreadLocked(other) ? { isLocked: true as const } : other.title !== undefined && { title: other.title }),
            };
        }),
    );

    return views.filter((view) => view !== undefined);
};

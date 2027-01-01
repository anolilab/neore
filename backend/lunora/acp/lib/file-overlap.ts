/**
 * Two of one person's chats changing the same file in the same folder of the same computer, so that one agent's work may overwrite the other's. Judged
 * when a turn ends and written on both chats' sessions; it blocks nothing. Only a turn's own summary names files (`turn_end.summary`), so a change is
 * known when its turn ends, never mid-turn, and a write the agent does not report (a terminal command) is never seen.
 *
 * "The same folder" is the folder itself: a chat in a worktree writes nowhere another chat does, so it is neither recorded nor compared.
 */
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { sha256Hex } from "../../lib/crypto";
import { patchRow } from "../../lib/patch";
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
/** The other chats one turn's end looks into, and the warnings a chat holds. */
const CHATS_LOOKED_INTO = 5;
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
 * Records what the turn of `stream` changed and warns this chat and any other that changed one of the same files in the same folder: at most
 * {@link OVERLAP_CLOSE_MS} before the turn began, or at any remembered time when that chat is working right now. A turn that changed nothing costs
 * nothing; one that changed files reads the session, its chat and at most {@link SESSIONS_READ} sessions with a recent change.
 */
export const noteChangedFiles = async (
    ctx: MutationCtx,
    stream: Pick<Doc<"persistentStreams">, "_creationTime" | "threadId">,
    files: ReadonlyArray<{ path: string }>,
    now: number,
): Promise<void> => {
    if (files.length === 0) {
        return;
    }

    const threadId = stream.threadId as Id<"threads">;
    const session = await sessionOfThread(ctx, threadId);
    const thread = session && runsInFolder(session) ? await ctx.db.threads.findFirst({ where: { _id: threadId, userId: session.userId } }) : null;

    // A temporary chat is in no list, so no other chat could name it.
    if (!session || !thread || thread.deleted === true || thread.isTemporary === true) {
        return;
    }

    const paths = new Map(await Promise.all(files.map(async ({ path }) => [await hashOf(path), path] as const)));
    const since = now - REMEMBERED_MS;
    const changedFiles = [
        ...Array.from(paths.keys(), (hash) => {
            return { at: now, hash };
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

    const sharing = [...sharedWithOthers(page, session, paths, since)].slice(0, CHATS_LOOKED_INTO);
    let warnings = session.fileOverlaps;

    for (const [otherId, shared] of sharing) {
        const otherThread = await ctx.db.threads.findFirst({ where: { _id: otherId, userId: session.userId } });
        const other = await sessionOfThread(ctx, otherId);

        // A chat that has since gone to a worktree or another computer can no longer write here.
        if (!otherThread || otherThread.deleted === true || otherThread.isTemporary === true || !other || !isSameFolder(session, other)) {
            continue;
        }

        let hashes = [...shared].filter(([, at]) => at >= stream._creationTime - OVERLAP_CLOSE_MS).map(([hash]) => hash);

        if (hashes.length < shared.size && (await liveHostStream(ctx, otherId))) {
            hashes = [...shared.keys()];
        }

        if (hashes.length === 0) {
            continue;
        }

        const named = { files: hashes.map((hash) => paths.get(hash) as string).slice(0, FILES_NAMED), until: now + OVERLAP_SHOWN_MS };

        warnings = withWarning(warnings, { ...named, threadId: otherId }, now);
        await patchRow(ctx.db, "acpSessions", other, { fileOverlaps: withWarning(other.fileOverlaps, { ...named, threadId }, now) });
    }

    await patchRow(ctx.db, "acpSessions", session, { changedAt: now, changedFiles, ...(warnings !== undefined && { fileOverlaps: warnings }) });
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

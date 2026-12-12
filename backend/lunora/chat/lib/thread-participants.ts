/**
 * Who else is in each chat of the caller's sidebar page: up to `MAX_PARTICIPANTS_SHOWN` live grantees per chat and how far
 * the read got.
 *
 * Reads the caller's own grants on the chats the page lists (`threadAccess`, `ownerId` and `threadId in …`, behind
 * `systemDb` because the read policy shows an owner only the grants of chats already admitted). Expired grants and ones a
 * removal is deleting are filtered in the query, so stale rows never use the budget. Only the name and picture of a grantee
 * leave, never the e-mail address, as in the share dialog for a non-admin.
 *
 * One budget per request, however large the page: at most `MAX_PARTICIPANT_CHATS` chats are read, in batches of
 * `THREADS_PER_READ`, `BATCH_CONCURRENCY` at a time, and at most `GRANT_ROWS_BUDGET` grant rows in all, far below the
 * transaction's read limit. An entry says what is known of a shared chat (`coverage`):
 * - `complete`: every live grant was read;
 * - `incomplete`: some were read, more may exist (the known people are still listed).
 * A batch reads in chat-id order, so when its budget runs out the chats before the last one read are `complete` and that one
 * is `incomplete`. A chat the budget did not reach gets NO entry: it may be private, so it shows as a plain row rather than
 * claiming to be shared. A chat read to the end with no live grant is not shared and has no entry either.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { systemDb } from "../../lib/rls/scope";
import { storedRows } from "../../lib/stored-row";

/** User ids per read of the `user` table. */
const USER_IDS_PER_READ = 50;

/** People a row shows by face; the rest are counted. */
export const MAX_PARTICIPANTS_SHOWN = 3;

/** Chats per read of their grants. */
const THREADS_PER_READ = 25;
/** Batches read at the same time. */
const BATCH_CONCURRENCY = 2;

/** Chats read per request; the rest of a larger page gets no entry. */
export const MAX_PARTICIPANT_CHATS = 150;
/** Grants one page of a batch returns, and the rows all batches may read between them. */
const GRANTS_PER_PAGE = 250;

export const GRANT_ROWS_BUDGET = 2000;

export type ParticipantCoverage = "complete" | "incomplete";

export interface ThreadParticipants {
    /** Live grantees read; with `incomplete` it is a floor. */
    count: number;
    /** What was read of this chat's grants. */
    coverage: ParticipantCoverage;
    people: { image?: string; name?: string; userId: string }[];
    threadId: string;
}

interface BatchRead {
    /** The cursor reached its end. */
    done: boolean;
    grants: Doc<"threadAccess">[];
}

interface Budget {
    rows: number;
}

/** One batch's live grants. `done` is false when the cursor was not followed to its end for want of budget. */
const readBatch = async (ctx: Pick<QueryCtx, "db">, ownerId: string, ids: string[], now: number, budget: Budget): Promise<BatchRead> => {
    const grants: Doc<"threadAccess">[] = [];
    let cursor: string | null = null;

    while (budget.rows > 0) {
        // Reserved before the query starts, so a lane running beside this one sees what is spoken for; the unused part comes back.
        const limit = Math.min(GRANTS_PER_PAGE, budget.rows);

        budget.rows -= limit;

        const result: { continueCursor: string | null; isDone: boolean; page: unknown[] } = await systemDb(ctx).threadAccess.findMany({
            // The primary: a replica may still hold a grant a removal deleted, and a list built from it would be cached.
            consistency: "primary",
            cursor,
            limit,
            orderBy: [{ threadId: "asc" }, { _creationTime: "asc" }],
            where: {
                AND: [
                    { ownerId, threadId: { in: ids as never[] } },
                    // Not a copy being deleted (its revision is negated), and not past its expiry.
                    { OR: [{ revision: { isNull: true } }, { revision: { gte: 0 } }] },
                    { OR: [{ expiresAt: { isNull: true } }, { expiresAt: { gt: now } }] },
                ],
            },
        });

        budget.rows += limit - result.page.length;
        grants.push(...storedRows(result.page as Doc<"threadAccess">[]));

        if (result.isDone) {
            return { done: true, grants };
        }

        cursor = result.continueCursor;
    }

    return { done: false, grants };
};

const batchCoverage = (result: BatchRead | undefined, lastRead: string | undefined, threadId: string): ParticipantCoverage | "unread" => {
    if (result === undefined) {
        return "unread";
    }

    if (result.done) {
        return "complete";
    }

    // Read in chat-id order: what came before the last chat read is finished, that chat may continue, the rest was not reached.
    if (lastRead === undefined || threadId > lastRead) {
        return "unread";
    }

    return threadId < lastRead ? "complete" : "incomplete";
};

/** A person as a row shows them: name and picture, never an e-mail address. The picture is as stored; the client decides whether it loads. */
export interface UserProfile {
    image?: string;
    name: string;
}

/** The profiles of `userIds`, from one read of `user` per {@link USER_IDS_PER_READ} ids (a page can name more people than one D1 statement binds). */
export const readUserProfiles = async (ctx: Pick<QueryCtx, "db">, userIds: ReadonlyArray<string>): Promise<Map<string, UserProfile>> => {
    const profiles = new Map<string, UserProfile>();

    for (let from = 0; from < userIds.length; from += USER_IDS_PER_READ) {
        const ids = userIds.slice(from, from + USER_IDS_PER_READ);
        const { page } = await ctx.db.user.findMany({ limit: ids.length, where: { _id: { in: ids as never[] } } });

        for (const user of page) {
            profiles.set(user._id as string, { image: user.image ?? undefined, name: user.name });
        }
    }

    return profiles;
};

export const readThreadParticipants = async (
    ctx: Pick<QueryCtx, "db">,
    ownerId: string,
    threadIds: ReadonlyArray<string>,
    now: number,
): Promise<ThreadParticipants[]> => {
    const listed = [...new Set(threadIds)];

    if (listed.length === 0) {
        return [];
    }

    const read = listed.slice(0, MAX_PARTICIPANT_CHATS);
    const batches: string[][] = [];

    for (let from = 0; from < read.length; from += THREADS_PER_READ) {
        batches.push(read.slice(from, from + THREADS_PER_READ));
    }

    const budget: Budget = { rows: GRANT_ROWS_BUDGET };
    const results: (BatchRead | undefined)[] = batches.map(() => undefined);

    // A few batches at a time, each in its own lane; a batch that finds the budget gone reads nothing and stays unread.
    await Promise.all(
        Array.from({ length: BATCH_CONCURRENCY }, async (_, lane) => {
            for (let index = lane; index < batches.length; index += BATCH_CONCURRENCY) {
                results[index] = budget.rows > 0 ? await readBatch(ctx, ownerId, batches[index] ?? [], now, budget) : undefined;
            }
        }),
    );

    const granteesByThread = new Map<string, string[]>();
    const coverage = new Map<string, ParticipantCoverage | "unread">();

    batches.forEach((ids, index) => {
        const result = results[index];

        const lastRead = result?.grants.at(-1)?.threadId as string | undefined;

        for (const threadId of ids) {
            coverage.set(threadId, batchCoverage(result, lastRead, threadId));
        }

        const batchGrants = result?.grants ?? [];

        for (const grant of batchGrants) {
            if (grant.userId === ownerId) {
                continue;
            }

            const threadId = grant.threadId as string;
            const grantees = granteesByThread.get(threadId) ?? [];

            if (!grantees.includes(grant.userId)) {
                grantees.push(grant.userId);
            }

            granteesByThread.set(threadId, grantees);
        }
    });

    // Only the faces shown are read: the rest of a chat's grantees count without a user row.
    const shown = new Set<string>();

    for (const grantees of granteesByThread.values()) {
        for (const userId of grantees.slice(0, MAX_PARTICIPANTS_SHOWN)) {
            shown.add(userId);
        }
    }

    const profiles = await readUserProfiles(ctx, [...shown]);
    const entries: ThreadParticipants[] = [];

    for (const threadId of listed) {
        const grantees = granteesByThread.get(threadId) ?? [];
        const known = coverage.get(threadId) ?? "unread";

        // Not reached, or read to the end with nobody in it: nothing to say about it.
        if (known === "unread" || (known === "complete" && grantees.length === 0)) {
            continue;
        }

        entries.push({
            count: grantees.length,
            coverage: known,
            people: grantees.slice(0, MAX_PARTICIPANTS_SHOWN).map((userId) => {
                return { userId, ...profiles.get(userId) };
            }),
            threadId,
        });
    }

    return entries;
};

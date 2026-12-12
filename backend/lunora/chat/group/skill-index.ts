/**
 * The owner's group chats by the skills they name: `groupChatSkills`, one row per (thread, skill), kept in step with
 * `threads.groupChat` by the `threads` triggers below, so "does one of this owner's group chats use this skill" is an index
 * read, not a scan of the owner's newest 300 chats.
 *
 * An index is trusted only for an owner whose `groupChatSkillIndex` row says it is complete: the backfill
 * (`skill-index-backfill.ts`) marks that once it has walked every thread the owner had. Until then callers keep their bounded
 * scan. A row set by a trigger that failed would leave a stale index behind a set mark, so the triggers throw and fail the
 * thread write; they never log and go on.
 *
 * Imported by `schema.ts`: it must not import `_generated` at runtime.
 */
import type { TriggerBuilder, TriggerCtx } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";

/** Most rows one thread's reconcile reads: far over a group's participant cap. */
const ROWS_PER_THREAD = 500;

/** Rows read per page when looking for an outside chat that names a skill. */
const PAGE_SIZE = 100;

/** Rows read for one skill before the answer is "unknown": a bound far above any real owner, so one skill cannot make a read unbounded. */
export const ROWS_PER_SKILL = 5000;

/** Distinct threads one lookup reads before the rest are "unknown": each thread document can be large, and the shard reads at most 32 MiB per transaction. */
export const THREAD_READS_PER_LOOKUP = 10;

interface StoredRow {
    _id: string;
    skillId: string;
    userId: string;
}

/** Where the rows are read and written: the trigger's database, or a mutation's. */
interface IndexStore {
    insert: (row: { skillId: string; threadId: string; userId: string }) => Promise<void>;
    list: (threadId: string) => Promise<StoredRow[]>;
    remove: (id: string) => Promise<void>;
}

type GroupChat = Doc<"threads">["groupChat"];

/** The skill ids a group chat names, each once: its participants, then a synthesizer that is not one of them. */
export const groupSkillIds = (groupChat: GroupChat): string[] => {
    if (!groupChat) {
        return [];
    }

    const ids = new Set(groupChat.participants.map((participant) => participant.skillId));

    if (groupChat.synthesizerSkillId !== undefined) {
        ids.add(groupChat.synthesizerSkillId);
    }

    return [...ids];
};

interface ThreadFields {
    groupChat?: GroupChat;
    userId?: string;
}

/** What the index holds for a thread: its owner and the skill ids, sorted. A write that leaves it as it was touches nothing. */
const indexKey = (thread: ThreadFields | undefined): string =>
    thread?.userId === undefined ? "" : JSON.stringify([thread.userId, groupSkillIds(thread.groupChat).toSorted((a, b) => a.localeCompare(b))]);

const hasIds = (thread: ThreadFields | undefined): boolean => thread?.userId !== undefined && groupSkillIds(thread.groupChat).length > 0;

/**
 * Makes the thread's rows equal what it names now: rows for a skill it dropped (or another owner) go, a missing one is added.
 * Not a delta, so a thread half-indexed before a backfill reached it comes out right, and running it twice changes nothing.
 */
export const reconcileThreadIndex = async (store: IndexStore, threadId: string, thread: ThreadFields): Promise<void> => {
    const wanted = thread.userId === undefined ? [] : groupSkillIds(thread.groupChat);
    const kept = new Set<string>();

    const existing = await store.list(threadId);

    for (const row of existing) {
        if (row.userId !== thread.userId || !wanted.includes(row.skillId) || kept.has(row.skillId)) {
            await store.remove(row._id);
        } else {
            kept.add(row.skillId);
        }
    }

    for (const skillId of wanted) {
        if (!kept.has(skillId) && thread.userId !== undefined) {
            await store.insert({ skillId, threadId, userId: thread.userId });
        }
    }
};

const triggerStore = (context: TriggerCtx): IndexStore => {
    return {
        insert: async (row) => {
            await context.db.insert("groupChatSkills", row);
        },
        list: async (threadId) => {
            const { page } = await context.db.findMany("groupChatSkills", { limit: ROWS_PER_THREAD, where: { threadId } });

            return page as unknown as StoredRow[];
        },
        remove: async (id) => {
            await context.db.delete("groupChatSkills", id);
        },
    };
};

/** Whether the owner's erasure has begun, as `isAccountDeletionUnderway` reads it (a trigger has no query builder). */
const erasureUnderway = async (context: TriggerCtx, userId: string): Promise<boolean> => {
    const { page } = await context.db.findMany("gdprRequests", {
        limit: 1,
        where: { requestType: "deletion", status: { in: ["completed", "pending", "processing"] }, userId },
    });

    return page.length > 0;
};

/**
 * The `threads` triggers. Each is a no-op, with no read, unless the thread's owner or skill ids changed: a thread is written
 * on every reply, and nearly none of those writes touch a group's participants.
 */
export const groupSkillIndexTriggers = (t: TriggerBuilder) => {
    return {
        groupSkillIndexDelete: t.afterDelete(async (context, event) => {
            const previous = event.previous as unknown as ThreadFields;

            if (hasIds(previous)) {
                await reconcileThreadIndex(triggerStore(context), event.id, { userId: previous.userId });
            }
        }),
        groupSkillIndexInsert: t.afterInsert(async (context, event) => {
            const doc = event.doc as unknown as ThreadFields;

            // A chat created while the owner's erasure runs gets no index rows: the sweep that deletes them has already passed.
            if (hasIds(doc) && !(await erasureUnderway(context, doc.userId!))) {
                await reconcileThreadIndex(triggerStore(context), event.id, doc);
            }
        }),
        groupSkillIndexUpdate: t.afterUpdate(async (context, event) => {
            const previous = event.previous as unknown as ThreadFields;
            const doc = event.doc as unknown as ThreadFields;

            if (indexKey(previous) !== indexKey(doc)) {
                await reconcileThreadIndex(triggerStore(context), event.id, doc);
            }
        }),
    };
};

/** A mutation's view of the rows, for the backfill. */
export const mutationStore = (ctx: Pick<MutationCtx, "db">): IndexStore => {
    return {
        insert: async (row) => {
            await ctx.db.insert("groupChatSkills", row);
        },
        list: async (threadId) => {
            const { page } = await ctx.db.groupChatSkills.findMany({ limit: ROWS_PER_THREAD, where: { threadId } });

            return page as unknown as StoredRow[];
        },
        remove: async (id) => {
            await ctx.db.delete("groupChatSkills", id as Id<"groupChatSkills">);
        },
    };
};

/** Whether the owner's index covers every group chat they have, so a read of it may stand in for the scan. */
export const ownerIndexComplete = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const state = await ctx.db.groupChatSkillIndex.findFirst({ where: { userId } });

    return state?.completedAt !== undefined;
};

/** Whether one of the owner's group chats names the skill, when the owner's index is complete; `undefined` when it is not. */
export const indexedGroupNames = async (ctx: Pick<QueryCtx, "db">, userId: string, skillId: string): Promise<boolean | undefined> => {
    if (!(await ownerIndexComplete(ctx, userId))) {
        return undefined;
    }

    const row = await ctx.db.groupChatSkills.findFirst({ where: { skillId, userId } });

    return row !== null;
};

/**
 * For each of `skillIds`, one of the owner's group chats outside the plugin (`exceptInstallId`) that names it as a participant,
 * read from the index. A skill's rows are paged through until the first such chat; rows of the plugin's own groups do not stop the
 * walk. Rows of `ownThreadIds` (the plugin's groups the caller already read) are skipped unread, and any other thread is read once
 * across all skills, at most {@link THREAD_READS_PER_LOOKUP} of them. `unknown` is true when the answer cannot be trusted: a skill
 * with more than {@link ROWS_PER_SKILL} rows and no outside chat among them, a row whose thread is gone, or a thread past the read cap. Callers treat it as "may be used" (keep and detach), as they do for a scan that fills
 * its page. `undefined` when the owner's index is not complete: the caller scans.
 */
export const indexedGroupUsers = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    skillIds: ReadonlyArray<string>,
    exceptInstallId: string,
    ownThreadIds: ReadonlySet<string> = new Set(),
): Promise<{ unknown: boolean; users: Doc<"threads">[] } | undefined> => {
    if (!(await ownerIndexComplete(ctx, userId))) {
        return undefined;
    }

    const users = new Map<string, Doc<"threads">>();
    const threads = new Map<string, Doc<"threads"> | null>();
    let unknown = false;

    for (const skillId of skillIds) {
        let cursor: string | null = null;
        let read = 0;
        let found = false;
        let exhausted = false;

        while (!found && read < ROWS_PER_SKILL) {
            const result: { continueCursor: string | null; isDone: boolean; page: Doc<"groupChatSkills">[] } = await ctx.db.groupChatSkills.findMany({
                cursor,
                limit: PAGE_SIZE,
                where: { skillId, userId },
            });

            for (const row of result.page) {
                read += 1;

                if (ownThreadIds.has(row.threadId)) {
                    continue;
                }

                if (!threads.has(row.threadId) && threads.size >= THREAD_READS_PER_LOOKUP) {
                    unknown = true;
                    continue;
                }

                if (!threads.has(row.threadId)) {
                    threads.set(row.threadId, await ctx.db.get("threads", row.threadId as Doc<"threads">["_id"]));
                }

                const thread = threads.get(row.threadId);

                if (!thread) {
                    unknown = true;
                } else if (
                    thread.pluginInstallId !== exceptInstallId &&
                    thread.groupChat?.participants.some((participant) => participant.skillId === skillId)
                ) {
                    users.set(thread._id as string, thread);
                    found = true;
                    break;
                }
            }

            if (result.isDone || !result.continueCursor) {
                exhausted = true;
                break;
            }

            cursor = result.continueCursor;
        }

        // Out of budget with rows left and no outside chat found: the rest is not read.
        unknown ||= !found && !exhausted;
    }

    return { unknown, users: [...users.values()] };
};

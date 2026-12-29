/**
 * Thread collections: a person's named set of their own chats across projects.
 *
 * A chat is in at most one collection (`threads.collectionId`). A collection holds no archive or snooze state of its own: "Snooze all"
 * and "Archive all" write each member, because the wake rule lives on the thread row (`agent/table-writes.ts`) and a snooze kept on the
 * collection could not be woken by a member's failure. Deleting a collection dissolves it and leaves its chats alone.
 *
 * Every write refuses an impersonating admin (a collection mixes personal and organization chats), is charged once to `chat/update`,
 * and runs on the owner's shard: `threadCollections` is sharded with `threads`. There is no list query: the collections ride along
 * with `chat_composite.getThreadListData`, already the first-paint query.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx as MutationContext, QueryCtx as QueryContext } from "../../_generated/server";
import { threadHasLiveGuestLink, threadHasLiveStream, threadWaitsOnPerson } from "../../agent/auto-archive";
import { patchThread, setThreadCollection, setThreadSnooze } from "../../agent/table-writes";
import { markThreadArchived } from "../../agent/threads";
import { callerSessionNotOwn } from "../../auth/lib/caller-session";
import { authMutation, rateLimit } from "../../lib/crpc";
import { patchRow } from "../../lib/patch";
import { isThreadLocked } from "../../lib/thread-lock";
import { MAX_LENGTH } from "../../lib/validators";
import { snoozeUntilPullRequestChange } from "../../source-control/pr-snooze";
import { wakeLeaseHeld } from "../../source-control/pr-watch-wake-lease";
import { isSnoozeInRange, snoozeChoiceStamp, snoozeLengthLog, UNTIL_PULL_REQUEST_CHANGE } from "../lib/thread-state-logic";
import type { ArchiveSkipCode, CollectionColor, CollectionRefusalCode } from "./logic";
import {
    admitWithinCap,
    hasDuplicateCollectionName,
    joinRefusal,
    MAX_COLLECTION_MEMBERS,
    MAX_COLLECTIONS_PER_USER,
    MAX_THREADS_PER_CALL,
    normalizeCollectionName,
    validateCollectionName,
} from "./logic";

/**
 * Spelled out as literals because codegen cannot resolve a union built by a call; `v.from(...)` at the use sites is what lets it read
 * this const. The assertions below fail to compile if this drifts from the palette the web app renders from, or from the
 * `threadCollections.color` column, which `schema.ts` spells out the same way.
 */
const vCollectionColor = v.union(
    v.literal("gray"),
    v.literal("red"),
    v.literal("orange"),
    v.literal("amber"),
    v.literal("green"),
    v.literal("teal"),
    v.literal("blue"),
    v.literal("violet"),
    v.literal("pink"),
);

/** Why `setThreadsCollection` left a chat as it was, and why `archiveCollectionThreads` left a member: spelled out for codegen, pinned below. */
const vRefusalCode = v.union(v.literal("cap"), v.literal("gone"), v.literal("not_root"), v.literal("stateless"), v.literal("temporary"));
const vSkipCode = v.union(
    v.literal("gone"),
    v.literal("already_archived"),
    v.literal("locked"),
    v.literal("running"),
    v.literal("waiting"),
    v.literal("guest_link"),
);

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const colorValidatorMatchesPalette: Equal<Infer<typeof vCollectionColor>, CollectionColor> = true;
const colorColumnMatchesPalette: Equal<Doc<"threadCollections">["color"], CollectionColor> = true;
const refusalCodesMatch: Equal<Infer<typeof vRefusalCode>, CollectionRefusalCode> = true;
const skipCodesMatch: Equal<Infer<typeof vSkipCode>, ArchiveSkipCode> = true;

// eslint-disable-next-line sonarjs/void-use -- type-level assertions; `void` only marks the bindings as used.
void [colorValidatorMatchesPalette, colorColumnMatchesPalette, refusalCodesMatch, skipCodesMatch];

/** An admin acting as the person must not file, rename, snooze or archive for them. Reads stay open. */
const refuseImpersonation = (context: { user: { impersonatedBy?: string | null } }): void => {
    if (context.user.impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "Collections cannot be changed while impersonating");
    }
};

/** Why a chat may not be taken out of a collection: it must be the caller's own (a missing or foreign one answers `gone`). */
const leaveRefusal = (thread: Doc<"threads"> | null, userId: string): "gone" | undefined => (thread?.userId === userId ? undefined : "gone");

/** The caller's collections, oldest first, at most one past the per-person ceiling (so the ceiling is told from a full set). */
export const listUserCollections = async (context: Pick<QueryContext, "db">, userId: string): Promise<Doc<"threadCollections">[]> => {
    const { page } = await context.db.threadCollections.findMany({
        limit: MAX_COLLECTIONS_PER_USER + 1,
        orderBy: [{ createdAt: "asc" }, { _creationTime: "asc" }],
        where: { userId },
    });

    return page as unknown as Doc<"threadCollections">[];
};

/** A collection that is not the caller's answers as one that does not exist, so the answer is no oracle for which ids exist. */
export const requireOwnedCollection = async (
    context: MutationContext,
    collectionId: Id<"threadCollections">,
    userId: string,
): Promise<Doc<"threadCollections">> => {
    const collection = await context.db.get("threadCollections", collectionId);

    if (!collection || collection.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Collection not found");
    }

    return collection;
};

/**
 * The chats filed in a collection, trashed and archived ones too (they keep their place). At most `MAX_COLLECTION_MEMBERS` can be in one
 * collection, so one row more than that is a read that found too many: only a caller that writes every member checks for it.
 */
const readMembers = async (context: MutationContext, userId: string, collectionId: Id<"threadCollections">): Promise<Doc<"threads">[]> => {
    const { page } = await context.db.threads.findMany({
        limit: MAX_COLLECTION_MEMBERS + 1,
        orderBy: [{ _creationTime: "asc" }],
        where: { collectionId, userId },
    });

    return page as unknown as Doc<"threads">[];
};

const requireValidName = (rawName: string): string => {
    const name = normalizeCollectionName(rawName);
    const error = validateCollectionName(name);

    if (error) {
        throw new LunoraError("BAD_REQUEST", error);
    }

    return name;
};

/** A lucide icon's name: the web draws a name it does not know as the plain dot, so only its shape is checked. */
const ICON_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const vCollectionIcon = v
    .string()
    .max(MAX_LENGTH.short)
    .check((value) => ICON_NAME.test(value), { message: "Invalid icon name" });

/** Creates a collection of the caller's. Throws, in words for the person, over a bad or taken name and at the ceiling. */
export const insertCollection = async (
    context: MutationContext,
    userId: string,
    {
        byOthers,
        color,
        icon,
        name: rawName,
    }: {
        /** Named from a chat that took in another person's words (`nameByOthersAt`). */
        byOthers?: boolean;
        color: CollectionColor;
        icon?: string;
        name: string;
    },
): Promise<Id<"threadCollections">> => {
    const name = requireValidName(rawName);
    const existing = await listUserCollections(context, userId);

    if (existing.length >= MAX_COLLECTIONS_PER_USER) {
        throw new LunoraError("BAD_REQUEST", `You can create at most ${MAX_COLLECTIONS_PER_USER} collections`);
    }

    if (hasDuplicateCollectionName(name, existing)) {
        throw new LunoraError("CONFLICT", "A collection with this name already exists");
    }

    const { now } = context;
    const collectionId = await context.db.insert("threadCollections", {
        color,
        createdAt: now,
        ...(icon !== undefined && { icon }),
        name,
        ...(byOthers === true && { nameByOthersAt: now }),
        updatedAt: now,
        userId,
    });

    context.log.event("chat.create_thread_collection", { collectionCount: existing.length + 1 });

    return collectionId;
};

export const createThreadCollection = authMutation
    .use(rateLimit("chat/update"))
    .input({
        color: v.from(vCollectionColor),
        icon: v.optional(vCollectionIcon),
        name: v.string().max(MAX_LENGTH.short),
    })
    .output(v.object({ collectionId: v.string() }))
    .mutation(async ({ args: { color, icon, name: rawName }, ctx: context }) => {
        refuseImpersonation(context);

        // A name a session that is not the owner's own gives (a browser extension's grant) is not the owner's words (`nameByOthersAt`).
        const byOthers = await callerSessionNotOwn(context);

        return { collectionId: await insertCollection(context, context.user.userId, { byOthers, color, icon, name: rawName }) };
    });

export const updateThreadCollection = authMutation
    .use(rateLimit("chat/update"))
    .input({
        collectionId: v.id("threadCollections"),
        color: v.optional(v.from(vCollectionColor)),
        /** `null` takes the icon off: the dot shows again. */
        icon: v.optional(v.union(vCollectionIcon, v.null())),
        name: v.optional(v.string().max(MAX_LENGTH.short)),
        pinned: v.optional(v.boolean()),
        tinted: v.optional(v.boolean()),
    })
    .output(v.null())
    .mutation(async ({ args: { collectionId, color, icon, name: rawName, pinned, tinted }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;
        const collection = await requireOwnedCollection(context, collectionId, userId);
        const { now } = context;
        // An absent key leaves the column as it is; `pinnedAt: undefined` removes it (`patchRow`).
        const changes: Partial<Pick<Doc<"threadCollections">, "color" | "icon" | "name" | "nameByOthersAt" | "pinnedAt" | "tinted" | "updatedAt">> = {
            updatedAt: now,
        };

        if (rawName !== undefined) {
            const name = requireValidName(rawName);

            if (hasDuplicateCollectionName(name, await listUserCollections(context, userId), collectionId)) {
                throw new LunoraError("CONFLICT", "A collection with this name already exists");
            }

            changes.name = name;

            // A name a session that is not the owner's own gives (a browser extension's grant) is not the owner's words (`nameByOthersAt`).
            if (collection.nameByOthersAt === undefined && (await callerSessionNotOwn(context))) {
                changes.nameByOthersAt = now;
            }
        }

        if (color !== undefined) {
            changes.color = color;
        }

        if (icon !== undefined) {
            changes.icon = icon ?? undefined;
        }

        if (tinted !== undefined) {
            changes.tinted = tinted || undefined;
        }

        if (pinned !== undefined) {
            changes.pinnedAt = pinned ? (collection.pinnedAt ?? now) : undefined;
        }

        await patchRow(context.db, "threadCollections", collection, changes);

        context.log.event("chat.update_thread_collection", {
            colorChanged: color !== undefined,
            iconChanged: icon !== undefined,
            nameChanged: rawName !== undefined,
            pinChanged: pinned !== undefined,
            tintChanged: tinted !== undefined,
        });

        return null;
    });

export const deleteThreadCollection = authMutation
    .use(rateLimit("chat/update"))
    .input({ collectionId: v.id("threadCollections") })
    .output(v.object({ released: v.number() }))
    .mutation(async ({ args: { collectionId }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;

        await requireOwnedCollection(context, collectionId, userId);

        const members = await readMembers(context, userId, collectionId);

        for (const member of members) {
            await setThreadCollection(context.db, member, undefined);
        }

        await context.db.delete("threadCollections", collectionId);

        context.log.event("chat.delete_thread_collection", { released: members.length });

        return { released: members.length };
    });

/** Files the caller's chats in one of their collections, or takes them out with `null`. The caller has checked the collection is theirs. */
export const fileThreads = async (
    context: MutationContext,
    userId: string,
    threadIds: ReadonlyArray<Id<"threads">>,
    collectionId: Id<"threadCollections"> | null,
): Promise<{ applied: string[]; refused: { code: CollectionRefusalCode; threadId: string }[] }> => {
    const ids = [...new Set(threadIds)];
    const [rows, relationships] = await Promise.all([
        context.db.threads.findMany({ limit: ids.length, where: { _id: { in: ids } } }),
        context.db.threadRelationships.findMany({ limit: ids.length * 4, where: { threadId: { in: ids } } }),
    ]);
    const byId = new Map(rows.page.map((row) => [row._id as string, row as unknown as Doc<"threads">]));
    const hasParent = new Set(relationships.page.map((relationship) => relationship.threadId as string));
    const refused: { code: CollectionRefusalCode; threadId: string }[] = [];
    const candidates: string[] = [];

    for (const id of ids) {
        const thread = byId.get(id) ?? null;
        // A chat leaving its collection needs only to be the caller's own; one joining must also be a lasting root chat.
        const code = collectionId === null ? leaveRefusal(thread, userId) : joinRefusal(thread, userId, hasParent.has(id));

        if (code === undefined) {
            candidates.push(id);
        } else {
            refused.push({ code, threadId: id });
        }
    }

    let admitted = candidates;

    if (collectionId !== null) {
        // The cap counts every member still holding the id, trashed ones included: a trashed member returns on a restore.
        const held = await readMembers(context, userId, collectionId);
        const split = admitWithinCap(new Set(held.map((member) => member._id as string)), candidates);

        admitted = split.admitted;

        for (const threadId of split.overCap) {
            refused.push({ code: "cap", threadId });
        }
    }

    for (const id of admitted) {
        await setThreadCollection(context.db, byId.get(id)!, collectionId ?? undefined);
    }

    return { applied: admitted, refused };
};

export const setThreadsCollection = authMutation
    .use(rateLimit("chat/update"))
    .input({
        collectionId: v.union(v.id("threadCollections"), v.null()),
        threadIds: v.array(v.id("threads")).min(1).max(MAX_THREADS_PER_CALL),
    })
    .output(
        v.object({
            applied: v.array(v.string()),
            refused: v.array(v.object({ code: v.from(vRefusalCode), threadId: v.string() })),
        }),
    )
    .mutation(async ({ args: { collectionId, threadIds }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;

        // The collection first: a foreign and a missing one answer alike, whatever the chats are.
        if (collectionId !== null) {
            await requireOwnedCollection(context, collectionId, userId);
        }

        const { applied, refused } = await fileThreads(context, userId, threadIds, collectionId);

        context.log.event("chat.set_threads_collection", { applied: applied.length, cleared: collectionId === null, refused: refused.length });

        return { applied, refused };
    });

/**
 * Snoozes every chat of a collection that is in the list. `UNTIL_PULL_REQUEST_CHANGE` is decided per chat: one with no open pull request
 * is left as it is, and `withoutPullRequest` counts those.
 */
export const snoozeCollectionThreads = authMutation
    .use(rateLimit("chat/update"))
    .input({
        chosenAt: v.optional(v.number().check((value) => Number.isFinite(value), { message: "Invalid choice time" })),
        collectionId: v.id("threadCollections"),
        until: v.union(
            v.number().check((value) => Number.isFinite(value), { message: "Invalid snooze time" }),
            v.literal("pullRequestChange"),
        ),
    })
    .output(v.object({ snoozed: v.array(v.string()), withoutPullRequest: v.number() }))
    .mutation(async ({ args: { chosenAt, collectionId, until }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;

        await requireOwnedCollection(context, collectionId, userId);

        if (until !== UNTIL_PULL_REQUEST_CHANGE && !isSnoozeInRange(until, context.now)) {
            throw new LunoraError("BAD_REQUEST", "A snooze must end in the future, within a year");
        }

        // One stamp for the whole call, so a member's later wake (a failure, a question) is newer than this choice.
        const stamp = snoozeChoiceStamp(chosenAt, context.now);
        const snoozed: string[] = [];
        let withoutPullRequest = 0;
        const members = await readMembers(context, userId, collectionId);

        for (const member of members) {
            // A trashed, temporary or archived member is not in the list, so it is not hidden from it; a newer choice on the chat wins (`setThreadSnooze`).
            if (member.deleted === true || member.isTemporary === true || member.status === "archived") {
                continue;
            }

            if (until === UNTIL_PULL_REQUEST_CHANGE) {
                const outcome = await snoozeUntilPullRequestChange(context, member, stamp);

                if (outcome === "applied") {
                    snoozed.push(member._id);
                } else if (outcome === "no_open_pull_request") {
                    withoutPullRequest += 1;
                }
            } else if (await setThreadSnooze(context.db, member, until, stamp)) {
                snoozed.push(member._id);
            }
        }

        context.log.event("chat.snooze_collection", {
            snoozed: snoozed.length,
            ...(until === UNTIL_PULL_REQUEST_CHANGE ? { withoutPullRequest } : snoozeLengthLog(until, context.now)),
        });

        return { snoozed, withoutPullRequest };
    });

/** Brings back every snoozed chat of a collection, an "until I wake them" snooze included. A newer choice on a chat wins (`setThreadSnooze`). */
export const unsnoozeCollectionThreads = authMutation
    .use(rateLimit("chat/update"))
    .input({
        chosenAt: v.optional(v.number().check((value) => Number.isFinite(value), { message: "Invalid choice time" })),
        collectionId: v.id("threadCollections"),
    })
    .output(v.object({ unsnoozed: v.array(v.string()) }))
    .mutation(async ({ args: { chosenAt, collectionId }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;

        await requireOwnedCollection(context, collectionId, userId);

        const stamp = snoozeChoiceStamp(chosenAt, context.now);
        const unsnoozed: string[] = [];

        const members = await readMembers(context, userId, collectionId);

        for (const member of members) {
            if (member.snoozedUntil !== undefined && (await setThreadSnooze(context.db, member, undefined, stamp))) {
                unsnoozed.push(member._id);
            }
        }

        context.log.event("chat.unsnooze_collection", { unsnoozed: unsnoozed.length });

        return { unsnoozed };
    });

/**
 * Why a member is not archived, or `undefined` when it is. The checks run on the fresh row, in the order of the codes. The three run
 * checks are the helpers `archiveBlocked` is made of (`agent/auto-archive.ts`), but this list is its own: a check added to `archiveBlocked`
 * must be added here too (`chat/AGENTS.md`).
 */
export const archiveSkipOf = async (context: MutationContext, userId: string, threadId: Id<"threads">): Promise<ArchiveSkipCode | undefined> => {
    const thread = await context.db.get("threads", threadId);

    // A chat made temporary after it was filed is no longer in the list as a member (the read leaves it out): as a trashed one, it is not acted on.
    if (!thread || thread.deleted === true || thread.isTemporary === true || thread.userId !== userId) {
        return "gone";
    }

    if (thread.status === "archived") {
        return "already_archived";
    }

    // The single path needs an unlock proof, which a batch never carries: a locked member is never opened here.
    if (isThreadLocked(thread)) {
        return "locked";
    }

    // `running` is what `isArchivable` keeps from the sweep too: a queued host turn or an app edit may hold no stream row yet.
    if (thread.status === "running" || (await threadHasLiveStream(context, threadId)) || (await wakeLeaseHeld(context, userId, threadId, context.now))) {
        return "running";
    }

    if (await threadWaitsOnPerson(context, threadId)) {
        return "waiting";
    }

    // Archiving would withdraw the link and the notes waiting on it unseen: the person archives that chat alone.
    return (await threadHasLiveGuestLink(context, threadId)) ? "guest_link" : undefined;
};

export const archiveCollectionThreads = authMutation
    .use(rateLimit("chat/update"))
    .input({ collectionId: v.id("threadCollections") })
    .output(
        v.object({
            archived: v.array(v.string()),
            batchAt: v.number(),
            skipped: v.array(v.object({ code: v.from(vSkipCode), threadId: v.string() })),
        }),
    )
    .mutation(async ({ args: { collectionId }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;

        await requireOwnedCollection(context, collectionId, userId);

        const members = await readMembers(context, userId, collectionId);

        // The cap makes this unreachable; it is a guard against an unbounded batch, and it writes nothing.
        if (members.length > MAX_COLLECTION_MEMBERS) {
            throw new LunoraError("BAD_REQUEST", "This collection has too many chats to archive at once");
        }

        // One stamp for the batch: `restoreCollectionThreads` brings back exactly the members this call archived.
        const batchAt = context.now;
        const archived: string[] = [];
        const skipped: { code: ArchiveSkipCode; threadId: string }[] = [];

        // One transaction: if a write throws, nothing is archived, and a retry is safe (an archived member answers `already_archived`).
        for (const member of members) {
            const code = await archiveSkipOf(context, userId, member._id);

            if (code === undefined) {
                await markThreadArchived(context, member._id);
                archived.push(member._id);
            } else {
                skipped.push({ code, threadId: member._id });
            }
        }

        const counts: Record<string, number> = { archived: archived.length };

        for (const { code } of skipped) {
            counts[code] = (counts[code] ?? 0) + 1;
        }

        context.log.event("chat.collection_archive", counts);

        return { archived, batchAt, skipped };
    });

export const restoreCollectionThreads = authMutation
    .use(rateLimit("chat/update"))
    .input({ batchAt: v.number(), collectionId: v.id("threadCollections") })
    .output(v.object({ restored: v.array(v.string()) }))
    .mutation(async ({ args: { batchAt, collectionId }, ctx: context }) => {
        refuseImpersonation(context);

        const { userId } = context.user;

        await requireOwnedCollection(context, collectionId, userId);

        const restored: string[] = [];
        const members = await readMembers(context, userId, collectionId);

        // Only a member still in the collection, still archived and archived by that very batch: one archived again later, or by hand, stays.
        for (const member of members) {
            if (member.deleted === true || member.status !== "archived" || member.archivedAt !== batchAt) {
                continue;
            }

            await patchThread(context.db, member._id, { status: "active", updatedAt: context.now });
            restored.push(member._id);
        }

        context.log.event("chat.collection_restore", { restored: restored.length });

        return { restored };
    });

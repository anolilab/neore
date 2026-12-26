/**
 * Where a person's shares are recorded, one source per way of sharing. Each reads a page of the caller's own rows, whichever table holds
 * them, and answers them in one shape.
 *
 * Every source is keyed on the caller: on the owner of the item, or, for a snapshot link, on its maker too. The `.global()` grants and
 * invites are read past row-level security, because their policies admit a row only once its chat or page was opened; so `userId` in
 * the `where` is what keeps another person's rows out, and each row is built field by field: never a token or its hash, and no title
 * of a chat that has none to show. The `.global()` rows are read on the primary: a replica could still show a share that was just ended, or
 * miss one that was just made. Whoever adds a way to share an item adds its source here (`shared-items/AGENTS.md`).
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isTombstonedGrant } from "../agent/live-grant";
import { cardMayShowTitle } from "../agent/share-card";
import { snapshotStillShows } from "../chat/lib/snapshot-draft";
import { systemDb } from "../lib/rls/scope";
import { storedPage } from "../lib/stored-row";

export const vSharedItem = v.object({
    /** Who a link or a skill is for, where it is not everyone. */
    audience: v.optional(v.union(v.literal("anyone"), v.literal("organization"))),
    expiresAt: v.optional(v.number()),
    /** The address a chat's invite was sent to. */
    invitedEmail: v.optional(v.string()),
    /** The chat, page, skill, workflow or knowledge collection that is shared. */
    itemId: v.string(),
    /** The item belongs to someone else: a snapshot link the caller made on a chat they help to manage. */
    itemOfAnother: v.optional(v.literal(true)),
    kind: v.union(
        v.literal("chat_guest_link"),
        v.literal("chat_invite"),
        v.literal("chat_organization"),
        v.literal("chat_person"),
        v.literal("chat_public"),
        v.literal("chat_snapshot"),
        v.literal("knowledge_collection"),
        v.literal("page_invite"),
        v.literal("page_person"),
        v.literal("page_public"),
        v.literal("skill"),
        v.literal("workflow_public"),
    ),
    organizationId: v.optional(v.string()),
    permission: v.optional(v.string()),
    /** The person a grant is for. Their address too: the owner manages the item's sharing, whose own dialog shows it. */
    person: v.optional(v.object({ email: v.optional(v.string()), id: v.string(), name: v.string() })),
    sharedAt: v.optional(v.number()),
    /** What the revoke of this kind names: the invite's, the link's or the snapshot's id, the person's for a grant, else the item's. */
    shareId: v.string(),
    title: v.optional(v.string()),
});

export type SharedItem = Infer<typeof vSharedItem>;
export type SharedItemKind = SharedItem["kind"];

interface SourcePage {
    items: SharedItem[];
    /** Where this source goes on, or `null` when it has no more. */
    next: string | null;
}

export interface Source {
    /** Its rows carry whole documents (a page's text, a skill's instructions, a workflow's graph), so a call reads one such page and stops. */
    isHeavy?: true;
    read: (ctx: QueryCtx, userId: string, cursor: string | null, meter: ReadMeter) => Promise<SourcePage>;
}

/** What a call has read of whole chats, whose own system prompt can be as long as a row allows: the call stops once it is much. */
export interface ReadMeter {
    chars: number;
}

const weigh = (meter: ReadMeter, chats: ReadonlyArray<Doc<"threads">>): void => {
    for (const chat of chats) {
        meter.chars += JSON.stringify(chat).length;
    }
};

const LIGHT_PAGE = 25;
/** Rows a source reads whole that can hold up to 2 MB each: ten stay inside the 32 MiB one call may read. */
const HEAVY_PAGE = 10;

/** People read in one statement. */
const PEOPLE_PER_READ = 50;

/**
 * The caller's own chats among `threadIds` whose grants and invites still count: all but one being deleted for good. A temporary chat and one
 * in the trash keep them until they are removed (`resolveThreadReadAccess` asks neither), so both are listed, a temporary one without its title.
 */
const ownChats = async (ctx: QueryCtx, userId: string, threadIds: ReadonlyArray<string>, meter: ReadMeter): Promise<Map<string, Doc<"threads">>> => {
    const ids = [...new Set(threadIds)] as Id<"threads">[];

    if (ids.length === 0) {
        return new Map();
    }

    const { page } = await ctx.db.threads.findMany({ limit: ids.length, where: { _id: { in: ids }, userId } });

    weigh(meter, page);

    return new Map(page.filter((thread) => thread.deletingAt === undefined).map((thread) => [thread._id as string, thread]));
};

/** Whether a link or an organization share still shows the chat: none shows a temporary one or one in the trash. */
const isReachable = (thread: Pick<Doc<"threads">, "deleted" | "deletingAt" | "isTemporary">): boolean =>
    thread.deleted !== true && thread.deletingAt === undefined && thread.isTemporary !== true;

const titleOfChat = (thread: Doc<"threads">): { title?: string } => (thread.title && cardMayShowTitle(thread) ? { title: thread.title } : {});

const peopleOf = async (ctx: QueryCtx, userIds: ReadonlyArray<string>): Promise<Map<string, NonNullable<SharedItem["person"]>>> => {
    const people = new Map<string, NonNullable<SharedItem["person"]>>();
    const ids = [...new Set(userIds)];

    for (let from = 0; from < ids.length; from += PEOPLE_PER_READ) {
        const batch = ids.slice(from, from + PEOPLE_PER_READ);
        const { page } = await ctx.db.user.findMany({ limit: batch.length, where: { _id: { in: batch as never[] } } });

        for (const user of page) {
            people.set(user._id as string, { email: user.email || undefined, id: user._id as string, name: user.name });
        }
    }

    return people;
};

/** A grant whose account is gone still stands until it is removed, so it is listed, without a name. */
const personOf = (people: ReadonlyMap<string, NonNullable<SharedItem["person"]>>, id: string): NonNullable<SharedItem["person"]> =>
    people.get(id) ?? { id, name: "" };

const nextOf = (result: { continueCursor?: string | null; isDone?: boolean }): string | null => (result.isDone ? null : (result.continueCursor ?? null));

/** When an organization share was made: its marker begins with the time (`agent/org-share.ts#newShareMarker`). */
const markerTime = (marker: string | undefined): number | undefined => {
    const at = Number(marker?.split(".", 1)[0]);

    return Number.isFinite(at) && at > 0 ? at : undefined;
};

export const SOURCES: Readonly<Record<SharedItemKind, Source>> = {
    chat_guest_link: {
        read: async (ctx, userId, cursor, meter) => {
            const result = await ctx.db
                .query("threadGuestLinks")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .paginate({ cursor, numItems: HEAVY_PAGE });
            const live = result.page.filter((link) => link.expiresAt > ctx.now);
            const chats = await ownChats(
                ctx,
                userId,
                live.map((link) => link.threadId),
                meter,
            );

            return {
                items: live.flatMap((link) => {
                    const chat = chats.get(link.threadId);

                    // The trash withdraws the link.
                    return chat && chat.deleted !== true
                        ? [
                              {
                                  ...titleOfChat(chat),
                                  expiresAt: link.expiresAt,
                                  itemId: link.threadId as string,
                                  kind: "chat_guest_link" as const,
                                  sharedAt: link.createdAt,
                                  shareId: link._id as string,
                              },
                          ]
                        : [];
                }),
                next: nextOf(result),
            };
        },
    },
    chat_invite: {
        read: async (ctx, userId, cursor, meter) => {
            const result = storedPage(
                await systemDb(ctx).threadInvites.findMany({
                    consistency: "primary",
                    cursor,
                    limit: HEAVY_PAGE,
                    where: { expiresAt: { gt: ctx.now }, ownerId: userId, status: "pending" },
                }),
            );
            const chats = await ownChats(
                ctx,
                userId,
                result.page.map((invite) => invite.threadId),
                meter,
            );

            return {
                items: result.page.flatMap((invite) => {
                    const chat = chats.get(invite.threadId);

                    return chat
                        ? [
                              {
                                  ...titleOfChat(chat),
                                  expiresAt: invite.expiresAt,
                                  invitedEmail: invite.invitedEmail,
                                  itemId: invite.threadId as string,
                                  kind: "chat_invite" as const,
                                  permission: invite.permission,
                                  sharedAt: invite._creationTime,
                                  shareId: invite._id as string,
                              },
                          ]
                        : [];
                }),
                next: nextOf(result),
            };
        },
    },
    // The chat's own field, which is what counts as shared (`agent/org-share.ts`): a row without it grants nothing.
    chat_organization: {
        read: async (ctx, userId, cursor, meter) => {
            const result = await ctx.db
                .query("threads")
                .withIndex("by_user_and_orgSharedWith", (q) => q.eq("userId", userId).gt("orgSharedWith", ""))
                .paginate({ cursor, numItems: HEAVY_PAGE });

            weigh(meter, result.page);

            return {
                items: result.page
                    .filter((chat) => isReachable(chat))
                    .map((chat) => {
                        const sharedAt = markerTime(chat.orgShareId);

                        return {
                            ...titleOfChat(chat),
                            itemId: chat._id as string,
                            kind: "chat_organization" as const,
                            organizationId: chat.orgSharedWith,
                            permission: "read",
                            ...(sharedAt !== undefined && { sharedAt }),
                            shareId: chat._id as string,
                        };
                    }),
                next: nextOf(result),
            };
        },
    },
    chat_person: {
        read: async (ctx, userId, cursor, meter) => {
            const result = storedPage(
                await systemDb(ctx).threadAccess.findMany({ consistency: "primary", cursor, limit: HEAVY_PAGE, where: { ownerId: userId } }),
            );
            const live = result.page.filter(
                (grant) => !isTombstonedGrant(grant) && grant.userId !== userId && (grant.expiresAt === undefined || grant.expiresAt >= ctx.now),
            );
            const chats = await ownChats(
                ctx,
                userId,
                live.map((grant) => grant.threadId),
                meter,
            );
            const people = await peopleOf(
                ctx,
                live.map((grant) => grant.userId),
            );

            return {
                items: live.flatMap((grant) => {
                    const chat = chats.get(grant.threadId);

                    return chat
                        ? [
                              {
                                  ...titleOfChat(chat),
                                  ...(grant.expiresAt !== undefined && { expiresAt: grant.expiresAt }),
                                  itemId: grant.threadId as string,
                                  kind: "chat_person" as const,
                                  permission: grant.permission,
                                  person: personOf(people, grant.userId),
                                  sharedAt: grant.grantedAt,
                                  shareId: grant.userId,
                              },
                          ]
                        : [];
                }),
                next: nextOf(result),
            };
        },
    },
    chat_public: {
        read: async (ctx, userId, cursor, meter) => {
            const result = await ctx.db
                .query("threads")
                .withIndex("by_user_and_isPublic", (q) => q.eq("userId", userId).eq("isPublic", true))
                .paginate({ cursor, numItems: HEAVY_PAGE });

            weigh(meter, result.page);

            return {
                items: result.page
                    .filter((chat) => isReachable(chat))
                    .map((chat) => {
                        return {
                            ...titleOfChat(chat),
                            audience: "anyone" as const,
                            itemId: chat._id as string,
                            kind: "chat_public" as const,
                            shareId: chat._id as string,
                        };
                    }),
                next: nextOf(result),
            };
        },
    },
    // Also the links the caller made on another person's chat: `revokeSnapshot` lets their maker end them. Whether that chat still lets its
    // links show is only known on its owner's shard, so such a link is listed until it is ended or runs out.
    chat_snapshot: {
        read: async (ctx, userId, cursor, meter) => {
            const result = storedPage(
                await systemDb(ctx).chatSnapshots.findMany({
                    consistency: "primary",
                    cursor,
                    limit: HEAVY_PAGE,
                    where: { AND: [{ expiresAt: { gt: ctx.now } }, { OR: [{ ownerId: userId }, { createdBy: userId }] }] },
                }),
            );

            const chats = await ownChats(
                ctx,
                userId,
                result.page.filter((link) => link.ownerId === userId).map((link) => link.threadId),
                meter,
            );
            // The page's own rule: a lock, the trash or a temporary chat ends its links at once, before the job has removed their rows.
            const shows = (link: { createdAt: number; ownerId: string; threadId: Id<"threads"> }): boolean => {
                const chat = chats.get(link.threadId);

                return link.ownerId !== userId || (chat !== undefined && snapshotStillShows(chat, link.createdAt));
            };

            return {
                items: result.page
                    .filter((link) => shows(link))
                    .map((link) => {
                        return {
                            audience: link.audience,
                            expiresAt: link.expiresAt,
                            itemId: link.threadId as string,
                            ...(link.ownerId !== userId && { itemOfAnother: true as const }),
                            kind: "chat_snapshot" as const,
                            ...(link.organizationId !== undefined && link.audience === "organization" && { organizationId: link.organizationId }),
                            sharedAt: link.createdAt,
                            shareId: link._id as string,
                            ...(link.title !== undefined && { title: link.title }),
                        };
                    }),
                next: nextOf(result),
            };
        },
    },
    // `organizationId` is there only while its owner shares it (`knowledge/collections.ts`), also once they left that organization.
    knowledge_collection: {
        read: async (ctx, userId, cursor) => {
            const result = storedPage(
                await systemDb(ctx).knowledgeCollections.findMany({
                    consistency: "primary",
                    cursor,
                    limit: LIGHT_PAGE,
                    where: { organizationId: { isNull: false }, userId },
                }),
            );

            return {
                items: result.page.map((collection) => {
                    return {
                        audience: "organization" as const,
                        itemId: collection._id as string,
                        kind: "knowledge_collection" as const,
                        ...(collection.organizationId !== undefined && { organizationId: collection.organizationId }),
                        permission: "read",
                        shareId: collection._id as string,
                        title: collection.name,
                    };
                }),
                next: nextOf(result),
            };
        },
    },
    page_invite: {
        isHeavy: true,
        read: async (ctx, userId, cursor) => {
            const result = storedPage(
                await systemDb(ctx).pageInvites.findMany({
                    consistency: "primary",
                    cursor,
                    limit: HEAVY_PAGE,
                    where: { expiresAt: { gt: ctx.now }, ownerId: userId, status: "pending" },
                }),
            );
            const ids = [...new Set(result.page.map((invite) => invite.pageId))];
            const { page: pages } = ids.length === 0 ? { page: [] } : await ctx.db.pages.findMany({ limit: ids.length, where: { _id: { in: ids }, userId } });
            const titles = new Map(pages.map((page) => [page._id as string, page.title]));

            return {
                items: result.page.flatMap((invite) => {
                    const title = titles.get(invite.pageId);

                    return title === undefined
                        ? []
                        : [
                              {
                                  expiresAt: invite.expiresAt,
                                  itemId: invite.pageId as string,
                                  kind: "page_invite" as const,
                                  permission: invite.permission,
                                  sharedAt: invite.createdAt,
                                  shareId: invite._id as string,
                                  title,
                              },
                          ];
                }),
                next: nextOf(result),
            };
        },
    },
    page_person: {
        read: async (ctx, userId, cursor) => {
            const result = storedPage(
                await systemDb(ctx).pageAccess.findMany({ consistency: "primary", cursor, limit: LIGHT_PAGE, where: { ownerId: userId } }),
            );
            const people = await peopleOf(
                ctx,
                result.page.map((grant) => grant.userId),
            );

            return {
                items: result.page.map((grant) => {
                    return {
                        itemId: grant.pageId as string,
                        kind: "page_person" as const,
                        permission: grant.permission,
                        person: personOf(people, grant.userId),
                        sharedAt: grant.grantedAt,
                        shareId: grant.userId,
                        // The page's title as its grant copies it, so its text is not read here.
                        ...(grant.title !== undefined && { title: grant.title }),
                    };
                }),
                next: nextOf(result),
            };
        },
    },
    page_public: {
        isHeavy: true,
        read: async (ctx, userId, cursor) => {
            const result = await ctx.db
                .query("pages")
                .withIndex("by_user_and_isPublic", (q) => q.eq("userId", userId).eq("isPublic", true))
                .paginate({ cursor, numItems: HEAVY_PAGE });

            return {
                items: result.page.map((page) => {
                    return {
                        audience: "anyone" as const,
                        itemId: page._id as string,
                        kind: "page_public" as const,
                        shareId: page._id as string,
                        title: page.title,
                    };
                }),
                next: nextOf(result),
            };
        },
    },
    skill: {
        isHeavy: true,
        read: async (ctx, userId, cursor) => {
            const result = storedPage(
                await ctx.db.skills.findMany({
                    consistency: "primary",
                    cursor,
                    limit: HEAVY_PAGE,
                    where: { userId, visibility: { in: ["organization", "public"] } },
                }),
            );

            return {
                items: result.page.map((skill) => {
                    const audience = skill.visibility === "public" ? ("anyone" as const) : ("organization" as const);

                    return {
                        audience,
                        itemId: skill._id as string,
                        kind: "skill" as const,
                        ...(audience === "organization" && skill.organizationId !== undefined && { organizationId: skill.organizationId }),
                        shareId: skill._id as string,
                        title: skill.name,
                    };
                }),
                next: nextOf(result),
            };
        },
    },
    workflow_public: {
        isHeavy: true,
        read: async (ctx, userId, cursor) => {
            const result = storedPage(
                await ctx.db.projects.findMany({
                    consistency: "primary",
                    cursor,
                    limit: HEAVY_PAGE,
                    where: { isPublic: true, projectType: "workflow", userId },
                }),
            );

            return {
                items: result.page.map((workflow) => {
                    return {
                        audience: "anyone" as const,
                        itemId: workflow._id as string,
                        kind: "workflow_public" as const,
                        ...(workflow.galleryPublishedAt !== undefined && { sharedAt: workflow.galleryPublishedAt }),
                        shareId: workflow._id as string,
                        title: workflow.title,
                    };
                }),
                next: nextOf(result),
            };
        },
    },
};

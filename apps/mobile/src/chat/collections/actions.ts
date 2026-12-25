import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { ThreadTagColor } from "@neore/backend/chat/tags";
import type { Id } from "@neore/backend/dataModel";
import type { SnoozeEnd } from "@neore/client-runtime";

import { isRateLimited } from "@/browser/browser-view-state";

/** The slice of the client this uses, so tests can fake it. */
export type CollectionClient = Pick<LunoraClient, "mutation">;

/** The most chats one `setThreadsCollection` call takes (the backend's cap of a collection). */
export const MAX_CHATS_PER_CALL = 25;

/** The longest collection name the backend accepts. */
export const COLLECTION_NAME_MAX_LENGTH = 40;

export type CollectionColor = ThreadTagColor;

/** The palette a collection's colour comes from, the same one thread tags use (a name the backend does not allow fails the type check). */
export const COLLECTION_COLORS = ["gray", "red", "orange", "amber", "green", "teal", "blue", "violet", "pink"] as const satisfies ReadonlyArray<CollectionColor>;

/** A saved colour is any string, since a row may come from another build: one this build does not know reads as gray. */
export const asCollectionColor = (color: string): CollectionColor => COLLECTION_COLORS.find((known) => known === color) ?? "gray";

const collection = (collectionId: string): Id<"threadCollections"> => collectionId as Id<"threadCollections">;

/**
 * What a filing call did. `refused` are chats the backend would not file, each with its code. `failed` are chats of a call that
 * threw, and `unsent` the chats after a call the server's request limit stopped. Every write here is told `onlineOnly`: offline it
 * fails at once and is never replayed on reconnect.
 */
export interface FileResult {
    applied: string[];
    failed: string[];
    isLimited: boolean;
    refused: { code: string; threadId: string }[];
    unsent: string[];
}

/**
 * Files chats in a collection, or takes them out with `null`, in calls of at most `MAX_CHATS_PER_CALL` one after another. A call that
 * throws leaves its chats in `failed` and the next call still goes; the request limit stops the rest.
 */
export const fileThreads = async (client: CollectionClient, threadIds: ReadonlyArray<string>, collectionId: string | null): Promise<FileResult> => {
    const result: FileResult = { applied: [], failed: [], isLimited: false, refused: [], unsent: [] };

    for (let start = 0; start < threadIds.length; start += MAX_CHATS_PER_CALL) {
        const chunk = threadIds.slice(start, start + MAX_CHATS_PER_CALL);

        try {
            // eslint-disable-next-line no-await-in-loop -- one call at a time: the server rate-limits a burst
            const answer = await client.mutation(
                api.chat.collections.functions.setThreadsCollection,
                // eslint-disable-next-line unicorn/no-null -- the backend takes `null` for "take out of every collection"
                { collectionId: collectionId === null ? null : collection(collectionId), threadIds: chunk as Id<"threads">[] },
                { onlineOnly: true },
            );

            result.applied.push(...answer.applied);
            result.refused.push(...answer.refused);
        } catch (error) {
            result.failed.push(...chunk);

            if (isRateLimited(error)) {
                result.isLimited = true;
                result.unsent.push(...threadIds.slice(start + MAX_CHATS_PER_CALL));

                break;
            }
        }
    }

    return result;
};

export const createCollection = async (client: CollectionClient, input: { color: CollectionColor; name: string }): Promise<string> => {
    const answer = await client.mutation(api.chat.collections.functions.createThreadCollection, input, { onlineOnly: true });

    return answer.collectionId;
};

export const updateCollection = async (
    client: CollectionClient,
    collectionId: string,
    changes: { color?: CollectionColor; name?: string; pinned?: boolean },
): Promise<void> => {
    await client.mutation(api.chat.collections.functions.updateThreadCollection, { collectionId: collection(collectionId), ...changes }, { onlineOnly: true });
};

/** Dissolves the collection: its chats stay, uncollected. */
export const deleteCollection = async (client: CollectionClient, collectionId: string): Promise<void> => {
    await client.mutation(api.chat.collections.functions.deleteThreadCollection, { collectionId: collection(collectionId) }, { onlineOnly: true });
};

/** One call, one charge: snoozes every member that can be, with the one stamp `chosenAt`. A snooze for a pull request leaves out the members with no open one. */
export const snoozeAll = async (
    client: CollectionClient,
    collectionId: string,
    until: SnoozeEnd,
    chosenAt: number,
): Promise<{ snoozed: string[]; withoutPullRequest: number }> =>
    await client.mutation(
        api.chat.collections.functions.snoozeCollectionThreads,
        { chosenAt, collectionId: collection(collectionId), until },
        { onlineOnly: true },
    );

/** One call, one charge: ends the snooze of every member that has one. A newer choice made on a chat elsewhere wins. */
export const wakeAll = async (client: CollectionClient, collectionId: string, chosenAt: number): Promise<string[]> => {
    const answer = await client.mutation(
        api.chat.collections.functions.unsnoozeCollectionThreads,
        { chosenAt, collectionId: collection(collectionId) },
        { onlineOnly: true },
    );

    return answer.unsnoozed;
};

/** The members the backend left as they were, by why. `already_archived` and `gone` are not ones the call left: nobody is told of them. */
export type SkipCode = "gone" | "already_archived" | "guest_link" | "locked" | "running" | "waiting";

export interface ArchiveAllResult {
    archived: string[];
    batchAt: number;
    skipped: { code: SkipCode; threadId: string }[];
}

/** One call, one charge, no optimistic change: what happened is what the answer says. A call that throws archived nothing. */
export const archiveAll = async (client: CollectionClient, collectionId: string): Promise<ArchiveAllResult> => {
    const answer = await client.mutation(api.chat.collections.functions.archiveCollectionThreads, { collectionId: collection(collectionId) }, { onlineOnly: true });

    return { archived: answer.archived, batchAt: answer.batchAt, skipped: answer.skipped };
};

/** Brings back the members the archive of `batchAt` archived and nothing else. */
export const restoreAll = async (client: CollectionClient, collectionId: string, batchAt: number): Promise<string[]> => {
    const answer = await client.mutation(api.chat.collections.functions.restoreCollectionThreads, { batchAt, collectionId: collection(collectionId) }, { onlineOnly: true });

    return answer.restored;
};

/** The skipped members worth telling the person about, counted by code: a member already archived or gone is not one the call left. */
export const skippedCounts = (skipped: ArchiveAllResult["skipped"]): Map<SkipCode, number> => {
    const counts = new Map<SkipCode, number>();

    for (const { code } of skipped) {
        if (code !== "already_archived" && code !== "gone") {
            counts.set(code, (counts.get(code) ?? 0) + 1);
        }
    }

    return counts;
};

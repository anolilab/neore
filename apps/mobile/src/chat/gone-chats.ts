import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";

import { withCatch } from "@/lib/guarded";
import type { ScopedCache } from "@/offline/cache";

import { forgetLastThread } from "./last-thread-store";
import { returnedPrompts } from "./returned-prompts";

interface Device {
    cache: ScopedCache | undefined;
    userId: string | undefined;
}

/** Takes everything of the chats off this phone. Each step is tried, whatever becomes of the one before it. */
const dropChats = async ({ cache, userId }: Device, threadIds: ReadonlyArray<string>): Promise<void> => {
    await withCatch(
        async () => {
            await cache?.forgetThreads(threadIds);
        },
        () => undefined,
    );

    if (userId !== undefined) {
        await withCatch(
            async () => {
                await Promise.all(threadIds.map((threadId) => forgetLastThread({ threadId, userId })));
            },
            () => undefined,
        );
    }
};

/** Nothing of a deleted chat stays to reopen: no saved message, returned prompt or file, and no read still under way puts one back. */
export const forgetDeletedChats = async (device: Device, threadIds: ReadonlyArray<string>): Promise<void> => {
    // Refused first: a cache write that fails must not leave the deleted chat's prompts to reopen.
    for (const threadId of threadIds) {
        returnedPrompts.forget(threadId, undefined, { isGone: true });
    }

    await dropChats(device, threadIds);
};

/** Asks the server which of these chats were deleted elsewhere, and forgets and answers those. One that is only hidden (locked, in the trash) can be read again later. */
export const forgetGoneChats = async (
    client: Pick<LunoraClient, "query">,
    device: Device,
    threadIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
    if (threadIds.length === 0) {
        return [];
    }

    const askedAt = Date.now();
    const { gone, hidden } = await client.query(api.chat.gone_chats.getGoneChats, { threadIds: [...threadIds] });

    if (gone.length > 0) {
        await forgetDeletedChats(device, gone);
    }

    for (const threadId of hidden) {
        returnedPrompts.forget(threadId, askedAt);
    }

    if (hidden.length > 0) {
        await dropChats(device, hidden);
    }

    return gone;
};

/**
 * After a list read: what is saved of chats it did not list is asked about, since a list that goes on past its first page says nothing of
 * them. A failure leaves them for the next read.
 */
export const forgetUnlistedGoneChats = async (
    client: Pick<LunoraClient, "query">,
    device: Device,
    listedIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
    const listed = new Set(listedIds);
    const saved = await device.cache?.loadSavedIds() ?? [];

    return await forgetGoneChats(
        client,
        device,
        saved.filter((threadId) => !listed.has(threadId)),
    );
};

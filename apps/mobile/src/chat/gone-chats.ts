import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";

import { withCatch } from "@/lib/guarded";
import type { ScopedCache } from "@/offline/cache";

import { forgetLastThread } from "./last-thread-store";
import type { ReturnedPrompt } from "./returned-prompts";
import { returnedPrompts } from "./returned-prompts";
import type { SavedStart } from "./saved-start";
import { findSavedStart } from "./saved-start";

/** Chats asked about in one call: the server takes 400. */
const ASKED_AT_ONCE = 200;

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
    const calls = Array.from({ length: Math.ceil(threadIds.length / ASKED_AT_ONCE) }, (_, index) => threadIds.slice(index * ASKED_AT_ONCE, (index + 1) * ASKED_AT_ONCE));
    const answers = await Promise.all(calls.map(async (asked) => await client.query(api.chat.gone_chats.getGoneChats, { threadIds: asked })));
    const gone = answers.flatMap((answer) => answer.gone);
    const hidden = answers.flatMap((answer) => answer.hidden);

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
 * A message of a new chat whose answer was lost may be saved, in a chat this phone never heard of: the server is asked which one, and the
 * item is linked to it, so it goes with that chat from then on. One whose chat is locked, deleted or in the trash is that chat's content, and
 * goes at once. Answers what became of the chat; `undefined` when nothing was saved, or nobody could say.
 */
export const followSavedStart = async (client: Pick<LunoraClient, "query">, device: Device, { clientMessageId, id }: ReturnedPrompt): Promise<Exclude<SavedStart["outcome"], "none"> | undefined> => {
    if (clientMessageId === null) {
        return undefined;
    }

    // When the lookup began: a refusal it reports is ordered against reads of the chat from here, not from when it lands.
    const askedAt = Date.now();
    const saved = await withCatch(
        async () => await findSavedStart(client, clientMessageId),
        () => undefined,
    );

    // An item that went meanwhile (a sign-out, a discard) takes nothing with it, and leaves nothing for the next account.
    if (saved === undefined || saved.outcome === "none" || !returnedPrompts.has(id)) {
        return undefined;
    }

    // A chat deleted for good has no id left to name.
    if (saved.threadId === "") {
        returnedPrompts.remove(id);

        return saved.outcome;
    }

    returnedPrompts.linkSaved(id, saved.threadId);

    if (saved.outcome === "ok" || saved.outcome === "denied") {
        return saved.outcome;
    }

    returnedPrompts.forget(saved.threadId, askedAt, { isGone: saved.outcome === "gone" });

    // A chat read successfully since the lookup began is open: the stale refusal stops nothing.
    if (!returnedPrompts.isRefused(saved.threadId)) {
        return undefined;
    }

    await dropChats(device, [saved.threadId]);

    return saved.outcome;
};

/** The items that may be saved in a chat nobody named yet: a new chat's, whose answer was lost. */
const unlinkedItems = (): ReadonlyArray<ReturnedPrompt> =>
    returnedPrompts
        .entries()
        .filter(({ item, state }) => state === "settled" && item.mayHaveBeenSent === true && item.threadId === undefined && item.savedThreadId === undefined)
        .map(({ item }) => item);

/**
 * After a list read: what is saved of chats it did not list, and the chats of messages that did not go out, are asked about, since a list
 * that goes on past its first page says nothing of them. A failure leaves them for the next read.
 */
export const forgetUnlistedGoneChats = async (
    client: Pick<LunoraClient, "query">,
    device: Device,
    listedIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
    await Promise.all(unlinkedItems().map(async (item) => await followSavedStart(client, device, item)));

    const listed = new Set(listedIds);
    const saved = new Set([...await device.cache?.loadSavedIds() ?? [], ...returnedPrompts.chatIds()]);

    return await forgetGoneChats(
        client,
        device,
        [...saved].filter((threadId) => !listed.has(threadId)),
    );
};

import type { DraftFrom } from "@neore/backend/not-typed-text";
import { useCallback, useSyncExternalStore } from "react";

import type { SentFile } from "./attachments/attachment-list";

/**
 * A prompt whose send did not go through, kept on the device until its person resends or discards it. It is its own item,
 * never merged into the composer. `clientMessageId` is the id the send used: a resend reuses it, so the server saves the
 * message once. It is `null` when the server said that id belongs to another request, so a resend takes a new one.
 */
export interface ReturnedPrompt {
    clientMessageId: string | null;
    /** The mark its first send carried: the server binds the id to it, so a resend names the same one. */
    draftFrom?: DraftFrom;
    /** The files it carried, uploaded already: a resend names the same ones. */
    files?: ReadonlyArray<SentFile>;
    id: string;
    /** Some attempt of this prompt got as far as a request, so the server may hold it: kept across every later attempt. */
    mayHaveBeenSent?: boolean;
    prompt: string;
    /** Why the send failed, and whether it may have reached the server. */
    reason: string;
    /** The chat the server saved this prompt into, once a lookup found it (`findSavedStart`): a refusal of that chat drops the item. */
    savedThreadId?: string;

    /**
     * The thread the failed request named, `undefined` for a new chat. A resend names the same one, whichever chat the item is
     * shown in by then: the server binds the id to that target, and answers the first send's ids when it saved.
     */
    threadId?: string;
}

/** What a message says of itself: its text, then the names of its files. */
export const messageTextOf = (prompt: string, files: ReadonlyArray<SentFile> = []): string =>
    [prompt, ...files.map(({ name }) => name)].filter((line) => line !== "").join("\n");

/** Every unsaved chat's key starts with this, then a number of its own (`app/chat/[threadId].tsx`). */
export const UNSAVED_CHAT_PREFIX = "new:";

/** An unsaved chat that holds returned prompts: what the chat list offers to reopen. */
export interface UnsavedChat {
    /** How many prompts it holds. */
    count: number;
    /** The chat's key: the route reopens the chat under it. */
    key: string;
    /** Whether any of its prompts may have reached the server: the list does not call those "not sent". */
    mayHaveBeenSent: boolean;
    /** The first prompt, for the list's row. */
    preview: string;
}

export interface ReturnedPrompts {
    /** Adds an item to the end of the chat's list, and returns its id. */
    add: (chat: string, item: Omit<ReturnedPrompt, "id">) => string;

    /**
     * Lets a chat the server refused hold items again: a read of it that BEGAN after the refusal succeeded. An older read that
     * lands late says nothing about the refusal.
     */
    allow: (chat: string, readStartedAt: number) => void;
    /** Drops every item: sign-out. */
    clear: () => void;

    /**
     * Drops a chat's items: the server refused the chat, so none of them can be resent. `observedAt` is when the refusal was
     * seen (a list read's start): a read of the chat that began after it and succeeded has shown the chat open since, so a
     * stale answer forgets nothing.
     */
    forget: (chat: string, observedAt?: number, options?: { isGone?: boolean }) => void;
    /** Whether the item is still queued, wherever it is now. */
    has: (id: string) => boolean;
    /** Whether the server refused the chat and nothing has read it since: no item is kept for it. */
    isRefused: (chat: string) => boolean;
    /** The chat's items, oldest first. The same array until the chat's items change. */
    list: (chat: string) => ReadonlyArray<ReturnedPrompt>;
    /** Moves a chat's items to the end of another chat's list: a new chat that got its server thread id. */
    move: (from: string, to: string) => void;
    /** How many refusals of the chat have been recorded: a screen compares it with what it has handled, so a second refusal is not missed. */
    refusalCount: (chat: string) => number;
    /** Drops an item wherever it is now (a new chat's items move), or does nothing when it is gone. */
    remove: (id: string) => void;
    /** The ids of the items a resend is still settling, in any screen. The same set until it changes. */
    resending: () => ReadonlySet<string>;
    /** Marks an item as being resent, or settled: its Discard and Resend are off in every screen meanwhile. */
    setResending: (id: string, isResending: boolean) => void;
    subscribe: (listener: () => void) => () => void;
    /** The unsaved chats that hold prompts, oldest first. The same array until a chat's items change. */
    unsavedChats: () => ReadonlyArray<UnsavedChat>;
    /** Changes an item wherever it is now, or does nothing when it is gone: it is never put back. */
    update: (id: string, patch: Partial<Omit<ReturnedPrompt, "id">>) => void;
    /** The item holding exactly this prompt, when exactly one does: sending that text is a resend of it. */
    withPrompt: (chat: string, prompt: string) => ReturnedPrompt | undefined;
}

const NONE: ReadonlyArray<ReturnedPrompt> = [];

/** An item that may have been saved keeps the target of its first request; any other goes to the chat it now sits in. */
const retargeted = (item: ReturnedPrompt, chat: string): ReturnedPrompt => {
    if (item.mayHaveBeenSent === true) {
        return item;
    }

    return { ...item, threadId: chat };
};

/**
 * The app's returned prompts, per chat key. They live outside any screen, so a prompt whose send failed while its chat was
 * left is still there when the chat is opened again. They do not outlive the app: nothing is written to storage.
 */
export const createReturnedPrompts = ({ now = Date.now }: { now?: () => number } = {}): ReturnedPrompts => {
    const chats = new Map<string, ReadonlyArray<ReturnedPrompt>>();
    const listeners = new Set<() => void>();
    let counter = 0;
    const refused = new Map<string, number>();
    const allowedFrom = new Map<string, number>();
    const refusalCounts = new Map<string, number>();
    // Chats the server deleted (or is deleting): no read of one reopens it, as a successful read reopens a chat that was only locked.
    const gone = new Set<string>();
    let resendingIds: ReadonlySet<string> = new Set();

    let unsavedSnapshot: ReadonlyArray<UnsavedChat> | undefined;

    const notify = (): void => {
        unsavedSnapshot = undefined;

        for (const listener of listeners) {
            listener();
        }
    };
    const itemsOf = (chat: string): ReadonlyArray<ReturnedPrompt> => chats.get(chat) ?? NONE;
    const chatOf = (id: string): string | undefined => {
        for (const [chat, items] of chats) {
            if (items.some((item) => item.id === id)) {
                return chat;
            }
        }

        return undefined;
    };
    const replace = (chat: string, items: ReadonlyArray<ReturnedPrompt>): void => {
        if (items.length === 0) {
            chats.delete(chat);
        } else {
            chats.set(chat, items);
        }

        notify();
    };

    return {
        add: (chat, item) => {
            counter += 1;

            const id = `returned-${counter}`;

            replace(chat, [...itemsOf(chat), { ...item, id }]);

            return id;
        },
        allow: (chat, readStartedAt) => {
            // A deleted chat stays refused: the server may still answer a read of it until its purge ends.
            if (gone.has(chat)) {
                return;
            }

            allowedFrom.set(chat, Math.max(allowedFrom.get(chat) ?? -Infinity, readStartedAt));

            if ((refused.get(chat) ?? -Infinity) < readStartedAt) {
                refused.delete(chat);
            }
        },
        clear: () => {
            chats.clear();
            refused.clear();
            allowedFrom.clear();
            gone.clear();
            resendingIds = new Set();
            notify();
        },
        forget: (chat, observedAt = now(), options = {}) => {
            if (options.isGone === true) {
                gone.add(chat);
            } else if ((allowedFrom.get(chat) ?? -Infinity) >= observedAt) {
                return;
            }

            refused.set(chat, now());
            refusalCounts.set(chat, (refusalCounts.get(chat) ?? 0) + 1);
            replace(chat, []);

            // An item the server saved into this chat is its content wherever the item is shown now.
            for (const [bucket, items] of chats) {
                if (items.some((item) => item.savedThreadId === chat)) {
                    replace(
                        bucket,
                        items.filter((item) => item.savedThreadId !== chat),
                    );
                }
            }
        },
        has: (id) => chatOf(id) !== undefined,
        isRefused: (chat) => refused.has(chat),
        list: itemsOf,
        move: (from, to) => {
            const items = itemsOf(from);

            if (from === to || items.length === 0) {
                return;
            }

            // A destination the server refused takes nothing, and nothing is dropped for it: the items stay where they are.
            if (refused.has(to)) {
                return;
            }

            chats.delete(from);
            // An item that never reached the server (or was refused) is sent to the chat it now sits in; one that may have been saved
            // keeps the target of its first request, so a retry matches the server's record.
            replace(to, [...itemsOf(to), ...items.map((item) => retargeted(item, to))]);
        },
        refusalCount: (chat) => refusalCounts.get(chat) ?? 0,
        remove: (id) => {
            const chat = chatOf(id);

            if (chat !== undefined) {
                replace(chat, itemsOf(chat).filter((item) => item.id !== id));
            }
        },
        resending: () => resendingIds,
        setResending: (id, isResending) => {
            if (resendingIds.has(id) === isResending) {
                return;
            }

            const next = new Set(resendingIds);

            if (isResending) {
                next.add(id);
            } else {
                next.delete(id);
            }

            resendingIds = next;
            notify();
        },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        unsavedChats: () => {
            unsavedSnapshot ??= [...chats]
                .filter(([key]) => key.startsWith(UNSAVED_CHAT_PREFIX))
                .map(([key, items]) => {
                    return { count: items.length, key, mayHaveBeenSent: items.some((item) => item.mayHaveBeenSent === true), preview: messageTextOf(items[0]?.prompt ?? "", items[0]?.files) };
                });

            return unsavedSnapshot;
        },
        update: (id, patch) => {
            const chat = chatOf(id);

            if (chat === undefined) {
                return;
            }

            replace(
                chat,
                itemsOf(chat).map((item) => {
                    if (item.id !== id) {
                        return item;
                    }

                    return { ...item, ...patch };
                }),
            );
        },
        withPrompt: (chat, prompt) => {
            // Text alone is not a resend of a message that carried files.
            const matches = itemsOf(chat).filter((item) => item.prompt === prompt && item.files === undefined);

            // Two items with this text are two sends: only an item's own Resend says which one is meant.
            return matches.length === 1 ? matches[0] : undefined;
        },
    };
};

/** The app's one store: the chat screen writes to it, and sign-out clears it. */
export const returnedPrompts = createReturnedPrompts();

/** The chat's returned prompts, as the screen shows them; it re-renders when they change. */
export const useReturnedPrompts = (store: ReturnedPrompts, chat: string): ReadonlyArray<ReturnedPrompt> => {
    const read = useCallback(() => store.list(chat), [store, chat]);

    return useSyncExternalStore(store.subscribe, read, read);
};

/** Whether the server refused the chat, and nothing has read it since; it re-renders when that changes. */
export const useIsChatRefused = (store: ReturnedPrompts, chat: string): boolean => {
    const read = useCallback(() => store.isRefused(chat), [store, chat]);

    return useSyncExternalStore(store.subscribe, read, read);
};

/** The ids of the items being resent, in any screen; it re-renders when they change. */
export const useResendingPrompts = (store: ReturnedPrompts): ReadonlySet<string> => useSyncExternalStore(store.subscribe, store.resending, store.resending);

/** The unsaved chats that hold returned prompts, for the chat list; it re-renders when they change. */
export const useUnsavedChats = (store: ReturnedPrompts): ReadonlyArray<UnsavedChat> => useSyncExternalStore(store.subscribe, store.unsavedChats, store.unsavedChats);

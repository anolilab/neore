import { holdSecrets } from "@neore/ai/utils";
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
    /** Why it is never written to the phone (`unsent-keeper.ts`), and gone when the app is closed: it holds a secret, or is too long to keep. */
    memoryOnly?: "secret" | "too_long";
    /** The model its first send named: the server binds the id to it too, and an update of the app may have changed the one new messages use. */
    model?: string;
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

/** One message of the store: an item of a chat's list, or a send on its way. */
export interface UnsentEntry {
    chat: string;
    /** A send of it is out and has not settled, so it may be the server's by now. */
    isSending: boolean;
    item: ReturnedPrompt;
}

export interface ReturnedPrompts {
    /** Adds an item to the end of the chat's list, and returns its id. */
    add: (chat: string, item: Omit<ReturnedPrompt, "id" | "memoryOnly">) => string;

    /**
     * Lets a chat the server refused hold items again: a read of it that BEGAN after the refusal succeeded. An older read that
     * lands late says nothing about the refusal.
     */
    allow: (chat: string, readStartedAt: number) => void;

    /** Notes a message whose first send is on its way, in no chat's list: what is kept of it if the app goes before the send settles. Returns its id. */
    beginSending: (chat: string, item: Omit<ReturnedPrompt, "id" | "memoryOnly" | "reason">) => string;
    /** Drops every item: sign-out. */
    clear: () => void;
    /** The send of `beginSending` settled: it is the server's, or an item now. */
    endSending: (id: string) => void;
    /** Everything the store holds, in the order it came to each chat. */
    entries: () => ReadonlyArray<UnsentEntry>;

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
    /** Puts back what an earlier run of the app left, ahead of what is there. A chat the server refused takes nothing, and a message that is here already is not doubled. */
    restore: (left: ReadonlyArray<{ chat: string; item: ReturnedPrompt }>) => void;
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

/** The longest message written to the phone, its files' names included: with the count the cache keeps, what bounds the space they take. */
export const MAX_KEPT_PROMPT_CHARS = 100_000;

/** Why a message must not be written to the phone, if it must not: judged as the message box judges a draft (`secrets/held-secrets.ts`). */
const memoryOnlyOf = ({ files, prompt }: Pick<ReturnedPrompt, "files" | "prompt">): Pick<ReturnedPrompt, "memoryOnly"> => {
    const text = messageTextOf(prompt, files);

    if (text.length > MAX_KEPT_PROMPT_CHARS) {
        return { memoryOnly: "too_long" };
    }

    return holdSecrets(text, { random: Math.random }).held.length > 0 ? { memoryOnly: "secret" } : {};
};

/**
 * The app's returned prompts, per chat key. They live outside any screen, so a prompt whose send failed while its chat was
 * left is still there when the chat is opened again, and `unsent-keeper.ts` keeps them on the phone, so they outlive the app.
 */
export const createReturnedPrompts = ({ now = Date.now }: { now?: () => number } = {}): ReturnedPrompts => {
    const chats = new Map<string, ReadonlyArray<ReturnedPrompt>>();
    const sends = new Map<string, { chat: string; item: ReturnedPrompt }>();
    const listeners = new Set<() => void>();
    // An item an earlier run left keeps its id: this run's never meet it.
    const run = now().toString(36);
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

    const nextId = (): string => {
        counter += 1;

        return `returned-${run}-${String(counter)}`;
    };

    return {
        add: (chat, item) => {
            const id = nextId();

            replace(chat, [...itemsOf(chat), { ...item, ...memoryOnlyOf(item), id }]);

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
        beginSending: (chat, item) => {
            const id = nextId();

            sends.set(id, { chat, item: { ...item, ...memoryOnlyOf(item), id, reason: "" } });
            notify();

            return id;
        },
        clear: () => {
            chats.clear();
            sends.clear();
            refused.clear();
            allowedFrom.clear();
            gone.clear();
            resendingIds = new Set();
            notify();
        },
        endSending: (id) => {
            if (sends.delete(id)) {
                notify();
            }
        },
        entries: () => [
            ...Array.from(chats, ([chat, items]) => items.map((item) => {
                return { chat, isSending: resendingIds.has(item.id), item };
            })).flat(),
            ...Array.from(sends.values(), (send) => {
                return { ...send, isSending: true };
            }),
        ],
        forget: (chat, observedAt = now(), options = {}) => {
            if (options.isGone === true) {
                gone.add(chat);
            } else if ((allowedFrom.get(chat) ?? -Infinity) >= observedAt) {
                return;
            }

            refused.set(chat, now());
            refusalCounts.set(chat, (refusalCounts.get(chat) ?? 0) + 1);

            for (const [id, send] of sends) {
                if (send.chat === chat) {
                    sends.delete(id);
                }
            }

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
        restore: (left) => {
            const known = [...Array.from(chats.values(), (items) => items).flat(), ...Array.from(sends.values(), ({ item }) => item)];
            const isKnown = (item: ReturnedPrompt): boolean =>
                known.some(({ clientMessageId, id }) => id === item.id || (clientMessageId !== null && clientMessageId === item.clientMessageId));

            for (const { chat, item } of left.toReversed()) {
                if (refused.has(chat) || gone.has(chat) || isKnown(item)) {
                    continue;
                }

                known.push(item);
                chats.set(chat, [item, ...itemsOf(chat)]);
            }

            notify();
        },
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

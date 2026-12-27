import { holdSecrets } from "@neore/ai/utils";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { REVIEW_MESSAGE_START } from "@neore/client-runtime";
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
    /** The files it carries, uploaded already: a resend names the same ones. */
    files?: ReadonlyArray<SentFile>;
    id: string;
    /** Some attempt of this prompt got as far as a request, so the server may hold it: kept across every later attempt. */
    mayHaveBeenSent?: boolean;
    /** Why it is never written to the phone (`unsent-keeper.ts`), and gone when the app is closed: it holds a secret, quotes the files on the person's computer, or is too long to keep. */
    memoryOnly?: "review" | "secret" | "too_long";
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

/** What is sent of a message: what its record holds from before its first request. */
type SentMessage = Omit<ReturnedPrompt, "id" | "mayHaveBeenSent" | "memoryOnly" | "reason" | "savedThreadId">;

/**
 * The one record of a message, from before its first request until the server has it or its person drops it.
 * `sending`: its first send is out, and no list shows it. `settled`: that send failed, and the message is an item of its chat.
 * `resending`: an item whose resend is out: its actions are off in every screen.
 */
export interface UnsentEntry {
    chat: string;
    /** When its first send began. */
    createdAt: number;
    item: ReturnedPrompt;
    state: "resending" | "sending" | "settled";
}

export interface ReturnedPrompts {
    /**
     * Lets a chat the server refused hold items again: a read of it that BEGAN after the refusal succeeded. An older read that
     * lands late says nothing about the refusal.
     */
    allow: (chat: string, readStartedAt: number) => void;

    /** An item is sent again, as `sent`: written with it, so an app that is killed meanwhile resends under the id that went out. */
    beginResend: (id: string, sent: Pick<ReturnedPrompt, "clientMessageId" | "model">) => void;
    /** Starts the record of a message whose first send begins, and returns its id. */
    beginSending: (chat: string, message: SentMessage) => string;
    /** The chats on the server whose words the store holds: those its items sit in, and those the server saved one into. */
    chatIds: () => ReadonlyArray<string>;
    /** Drops every record: sign-out (`unsentKeeper.signOut`). */
    clear: () => void;
    /** A send is over that neither settled nor went through: a first one leaves nothing, and an item is as it was. */
    endSend: (id: string) => void;
    /** Everything the store holds, in the order it came. */
    entries: () => ReadonlyArray<UnsentEntry>;

    /**
     * Drops a chat's records: the server refused the chat, so none of them can be resent. `observedAt` is when the refusal was
     * seen (a list read's start): a read of the chat that began after it and succeeded has shown the chat open since, so a
     * stale answer forgets nothing.
     */
    forget: (chat: string, observedAt?: number, options?: { isGone?: boolean }) => void;
    /** Whether the message still has its record, wherever it is now. */
    has: (id: string) => boolean;
    /** Whether the server refused the chat and nothing has read it since: no item is kept for it. */
    isRefused: (chat: string) => boolean;
    /** The records that are on the phone (`unsent-keeper.ts`): any other is gone when the app is closed. The same set until it changes. */
    kept: () => ReadonlySet<string>;
    /** Links an item to the chat the server saved it into, wherever the item is now. */
    linkSaved: (id: string, savedThreadId: string) => void;
    /** The chat's items, oldest first. The same array until the store changes. */
    list: (chat: string) => ReadonlyArray<ReturnedPrompt>;
    /** Moves a chat's items to the end of another chat's list: a new chat that got its server thread id. */
    move: (from: string, to: string) => void;
    /** How many refusals of the chat have been recorded: a screen compares it with what it has handled, so a second refusal is not missed. */
    refusalCount: (chat: string) => number;
    /** Drops a record wherever it is now: the server has the message, or its person discarded it. */
    remove: (id: string) => void;
    /** Takes the files out of an item that never reached the server. What is left is another message, so it takes an id of its own when it is sent. */
    removeFiles: (id: string, reason: string) => void;
    /** The ids of the items a resend is still settling, in any screen. The same set until the store changes. */
    resending: () => ReadonlySet<string>;
    /** Puts back what an earlier run of the app left, ahead of what is there. A chat the server refused takes nothing, and a record that is here already stays as it is. */
    restore: (left: ReadonlyArray<Omit<UnsentEntry, "state">>) => void;
    /** Says which records are on the phone. */
    setKept: (ids: ReadonlySet<string>) => void;
    /** A send failed: its message is an item, or one again. Nothing is put back for a record that is gone. */
    settle: (id: string, outcome: Pick<ReturnedPrompt, "clientMessageId" | "reason"> & { mayHaveBeenSent: boolean }) => void;
    subscribe: (listener: () => void) => () => void;
    /** The unsaved chats that hold prompts, oldest first. The same array until the store changes. */
    unsavedChats: () => ReadonlyArray<UnsavedChat>;
    /** The item holding exactly this prompt, when exactly one does: sending that text is a resend of it. */
    withPrompt: (chat: string, prompt: string) => ReturnedPrompt | undefined;
}

/** An item that may have been saved, or is on its way, keeps the target of its first request; any other goes to the chat it now sits in. */
const retargeted = ({ item, state, ...entry }: UnsentEntry, chat: string): UnsentEntry => {
    const isTargetKept = state !== "settled" || item.mayHaveBeenSent === true;

    return { ...entry, chat, item: isTargetKept ? item : { ...item, threadId: chat }, state };
};

/** The longest message written to the phone, its files' names included: with the count the cache keeps, what bounds the space they take. */
export const MAX_KEPT_PROMPT_CHARS = 100_000;

/** Why a message must not be written to the phone, if it must not: judged as the message box judges a draft (`secrets/held-secrets.ts`). */
const memoryOnlyOf = ({ files, prompt }: Pick<ReturnedPrompt, "files" | "prompt">): Pick<ReturnedPrompt, "memoryOnly"> => {
    const text = messageTextOf(prompt, files);

    // Comments on an agent's diff quote the files on the person's computer, which are kept in memory only.
    if (prompt.startsWith(REVIEW_MESSAGE_START)) {
        return { memoryOnly: "review" };
    }

    if (text.length > MAX_KEPT_PROMPT_CHARS) {
        return { memoryOnly: "too_long" };
    }

    return holdSecrets(text, { random: Math.random }).held.length > 0 ? { memoryOnly: "secret" } : {};
};

/**
 * The app's messages that did not go out: one record each, and this store is the only one that changes or drops it. They live outside any
 * screen, so a prompt whose send failed while its chat was left is still there when the chat is opened again; `unsent-keeper.ts` copies
 * the records to the phone, so they outlive the app.
 */
export const createReturnedPrompts = ({ now = Date.now }: { now?: () => number } = {}): ReturnedPrompts => {
    let entries: ReadonlyArray<UnsentEntry> = [];
    let keptIds: ReadonlySet<string> = new Set();
    const listeners = new Set<() => void>();
    // A record an earlier run left keeps its id: this run's never meet it.
    const run = now().toString(36);
    let counter = 0;
    const refused = new Map<string, number>();
    const allowedFrom = new Map<string, number>();
    const refusalCounts = new Map<string, number>();
    // Chats the server deleted (or is deleting): no read of one reopens it, as a successful read reopens a chat that was only locked.
    const gone = new Set<string>();

    // What the screens read, worked out once per change.
    const lists = new Map<string, ReadonlyArray<ReturnedPrompt>>();
    let resendingSnapshot: ReadonlySet<string> | undefined;
    let unsavedSnapshot: ReadonlyArray<UnsavedChat> | undefined;

    const notify = (): void => {
        lists.clear();
        resendingSnapshot = undefined;
        unsavedSnapshot = undefined;

        for (const listener of listeners) {
            listener();
        }
    };
    const write = (next: ReadonlyArray<UnsentEntry>): void => {
        entries = next;
        notify();
    };
    const isHeld = (id: string): boolean => entries.some(({ item }) => item.id === id);
    const change = (id: string, changed: (entry: UnsentEntry) => UnsentEntry): void => {
        if (isHeld(id)) {
            write(
                entries.map((entry) => {
                    if (entry.item.id !== id) {
                        return entry;
                    }

                    return changed(entry);
                }),
            );
        }
    };
    const remove = (id: string): void => {
        if (isHeld(id)) {
            write(entries.filter(({ item }) => item.id !== id));
        }
    };
    const list = (chat: string): ReadonlyArray<ReturnedPrompt> => {
        const items = lists.get(chat) ?? entries.filter((entry) => entry.chat === chat && entry.state !== "sending").map(({ item }) => item);

        lists.set(chat, items);

        return items;
    };

    return {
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
        beginResend: (id, sent) => {
            change(id, ({ item, ...entry }) => {
                return { ...entry, item: { ...item, ...sent }, state: "resending" };
            });
        },
        beginSending: (chat, message) => {
            counter += 1;

            const id = `returned-${run}-${String(counter)}`;

            write([...entries, { chat, createdAt: now(), item: { ...message, ...memoryOnlyOf(message), id, reason: "" }, state: "sending" }]);

            return id;
        },
        chatIds: () => {
            const ids = entries.flatMap(({ chat, item }) => [chat, item.savedThreadId]).filter((id) => id !== undefined);

            return ids.filter((id) => !id.startsWith(UNSAVED_CHAT_PREFIX));
        },
        clear: () => {
            refused.clear();
            allowedFrom.clear();
            gone.clear();
            keptIds = new Set();
            write([]);
        },
        endSend: (id) => {
            const state = entries.find(({ item }) => item.id === id)?.state;

            if (state === "sending") {
                remove(id);
            } else if (state === "resending") {
                change(id, (entry) => {
                    return { ...entry, state: "settled" };
                });
            }
        },
        entries: () => entries,
        forget: (chat, observedAt = now(), options = {}) => {
            if (options.isGone === true) {
                gone.add(chat);
            } else if ((allowedFrom.get(chat) ?? -Infinity) >= observedAt) {
                return;
            }

            refused.set(chat, now());
            refusalCounts.set(chat, (refusalCounts.get(chat) ?? 0) + 1);
            // One the server saved into this chat is its content wherever the item is shown now.
            write(entries.filter((entry) => entry.chat !== chat && entry.item.savedThreadId !== chat));
        },
        has: isHeld,
        isRefused: (chat) => refused.has(chat),
        kept: () => keptIds,
        linkSaved: (id, savedThreadId) => {
            change(id, ({ item, ...entry }) => {
                return { ...entry, item: { ...item, savedThreadId } };
            });
        },
        list,
        move: (from, to) => {
            // A destination the server refused takes nothing, and nothing is dropped for it: the items stay where they are.
            if (from === to || refused.has(to) || list(from).length === 0) {
                return;
            }

            const isMoved = (entry: UnsentEntry): boolean => entry.chat === from && entry.state !== "sending";

            // One that never reached the server (or was refused) is sent to the chat it now sits in; one that may have been saved
            // keeps the target of its first request, so a retry matches the server's record.
            write([...entries.filter((entry) => !isMoved(entry)), ...entries.filter((entry) => isMoved(entry)).map((entry) => retargeted(entry, to))]);
        },
        refusalCount: (chat) => refusalCounts.get(chat) ?? 0,
        remove,
        removeFiles: (id, reason) => {
            change(id, ({ item: { files: _files, memoryOnly: _memoryOnly, ...item }, ...entry }) => {
                // eslint-disable-next-line unicorn/no-null -- `null` is an item without an id (`ReturnedPrompt`)
                return { ...entry, item: { ...item, ...memoryOnlyOf(item), clientMessageId: null, reason } };
            });
        },
        resending: () => {
            resendingSnapshot ??= new Set(entries.filter(({ state }) => state === "resending").map(({ item }) => item.id));

            return resendingSnapshot;
        },
        restore: (left) => {
            const back = left.filter(({ chat, item }) => !refused.has(chat) && !isHeld(item.id));

            if (back.length === 0) {
                return;
            }

            write([
                ...back.map((entry): UnsentEntry => {
                    return { ...entry, state: "settled" };
                }),
                ...entries,
            ]);
        },
        setKept: (ids) => {
            if (ids.size === keptIds.size && [...ids].every((id) => keptIds.has(id))) {
                return;
            }

            keptIds = ids;
            notify();
        },
        settle: (id, outcome) => {
            change(id, ({ item, ...entry }) => {
                return { ...entry, item: { ...item, ...outcome }, state: "settled" };
            });
        },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        unsavedChats: () => {
            unsavedSnapshot ??= [...new Set(entries.map(({ chat }) => chat))]
                .filter((chat) => chat.startsWith(UNSAVED_CHAT_PREFIX) && list(chat).length > 0)
                .map((key) => {
                    const items = list(key);

                    return {
                        count: items.length,
                        key,
                        mayHaveBeenSent: items.some((item) => item.mayHaveBeenSent === true),
                        preview: messageTextOf(items[0]?.prompt ?? "", items[0]?.files),
                    };
                });

            return unsavedSnapshot;
        },
        withPrompt: (chat, prompt) => {
            // Text alone is not a resend of a message that carried files.
            const matches = list(chat).filter((item) => item.prompt === prompt && item.files === undefined);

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

/** The records that are on the phone; it re-renders when they change. */
export const useKeptPrompts = (store: ReturnedPrompts): ReadonlySet<string> => useSyncExternalStore(store.subscribe, store.kept, store.kept);

/** The unsaved chats that hold returned prompts, for the chat list; it re-renders when they change. */
export const useUnsavedChats = (store: ReturnedPrompts): ReadonlyArray<UnsavedChat> => useSyncExternalStore(store.subscribe, store.unsavedChats, store.unsavedChats);

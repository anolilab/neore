import { parseNotTypedDraft } from "@neore/backend/not-typed-text";

import type { StoredPrompt } from "@/offline/types";

import type { SentFile } from "./attachments/attachment-list";
import type { ReturnedPrompt, ReturnedPrompts } from "./returned-prompts";
import { returnedPrompts } from "./returned-prompts";
import { APP_CLOSED_MESSAGE } from "./unsent-send";

/** Where the messages that did not go out are kept (`ScopedCache`: the account's own offline cache). */
export interface UnsentStorage {
    loadUnsentPrompts: () => Promise<StoredPrompt[]>;
    saveUnsentPrompts: (changes: { removedIds: ReadonlyArray<string>; saved: ReadonlyArray<StoredPrompt> }) => Promise<void>;
}

/** What a stored value may hold: each field is judged before it is used. */
type StoredValue = Partial<Record<keyof ReturnedPrompt, unknown>>;

const isRecord = (value: unknown): value is StoredValue => typeof value === "object" && value !== null;

const isText = (value: unknown): value is string => typeof value === "string";

const isSentFile = (value: unknown): value is SentFile => isRecord(value) && isText(value.id) && "name" in value && isText(value.name);

/** A saved message read back, or `undefined` for a value another version wrote that this one cannot show. */
const readPrompt = ({ id, value }: StoredPrompt): ReturnedPrompt | undefined => {
    let stored: unknown;

    try {
        stored = JSON.parse(value);
    } catch {
        return undefined;
    }

    if (!isRecord(stored) || !isText(stored.prompt) || !isText(stored.reason)) {
        return undefined;
    }

    const draftFrom = parseNotTypedDraft(stored.draftFrom);

    return {
        // eslint-disable-next-line unicorn/no-null -- `null` is an item whose id the server refused (`ReturnedPrompt`)
        clientMessageId: isText(stored.clientMessageId) ? stored.clientMessageId : null,
        ...draftFrom !== null && draftFrom !== undefined && { draftFrom },
        ...Array.isArray(stored.files) && { files: stored.files.filter((file) => isSentFile(file)) },
        id,
        ...stored.mayHaveBeenSent === true && { mayHaveBeenSent: true },
        ...isText(stored.model) && { model: stored.model },
        prompt: stored.prompt,
        reason: stored.reason,
        ...isText(stored.savedThreadId) && { savedThreadId: stored.savedThreadId },
        ...isText(stored.threadId) && { threadId: stored.threadId },
    };
};

/**
 * Keeps the messages that did not go out on the phone, so an app that is killed loses none: those on their way, and those given back. Every change of the
 * store is written as it happens. One on its way is written as what it is once the app is gone: perhaps sent, and never confirmed. A message the store marks
 * `memoryOnly` (it holds a secret, or is too long) is never written.
 *
 * After a start they are shown again in their chats, and nothing is sent: each waits for its person, under the id its first send used.
 */
export const keepUnsentPrompts = ({ now = Date.now, storage, store }: { now?: () => number; storage: UnsentStorage; store: ReturnedPrompts }) => {
    const written = new Map<string, StoredPrompt>();
    // Rows whose removal failed: a message that was sent or dropped must not come back with the next start.
    const unremoved = new Set<string>();
    // The last thing asked for of the phone: the read of what is left there, then each write in its turn.
    let tail: Promise<void> = Promise.resolve();
    let unsubscribe: (() => void) | undefined;
    let isStopped = false;

    const write = async (before: Promise<void>, removedIds: ReadonlyArray<string>, saved: ReadonlyArray<StoredPrompt>) => {
        await before;

        try {
            await storage.saveUnsentPrompts({ removedIds, saved });
        } catch {
            // Still in memory; the next change writes it again, and removes what is still to go.
            for (const { id } of saved) {
                written.delete(id);
            }

            for (const id of removedIds) {
                unremoved.add(id);
            }
        }
    };

    const sync = () => {
        const kept = new Set<string>();
        const saved: StoredPrompt[] = [];

        for (const { chat, isSending, item } of store.entries()) {
            if (item.memoryOnly !== undefined) {
                continue;
            }

            const { id, ...rest } = item;
            const value = JSON.stringify(isSending ? { ...rest, mayHaveBeenSent: true, reason: APP_CLOSED_MESSAGE } : rest);
            const before = written.get(id);

            kept.add(id);

            if (before?.value !== value || before.chatKey !== chat) {
                const next = { chatKey: chat, createdAt: before?.createdAt ?? now(), id, ...item.savedThreadId !== undefined && { savedThreadId: item.savedThreadId }, value };

                written.set(id, next);
                saved.push(next);
            }
        }

        const removedIds = [...unremoved, ...written.keys()].filter((id) => !kept.has(id));

        unremoved.clear();

        for (const id of removedIds) {
            written.delete(id);
        }

        if (removedIds.length > 0 || saved.length > 0) {
            tail = write(tail, removedIds, saved);
        }
    };

    const load = async (): Promise<void> => {
        let stored: StoredPrompt[] = [];

        try {
            stored = await storage.loadUnsentPrompts();
        } catch {
            // An unreadable cache is an empty one.
        }

        if (isStopped) {
            return;
        }

        const restored = stored.flatMap((row) => {
            const item = readPrompt(row);

            written.set(row.id, row);

            return item === undefined ? [] : [{ chat: row.chatKey, item }];
        });

        store.restore(restored);
        unsubscribe = store.subscribe(sync);
        sync();
    };

    return {
        /** Shows again what an earlier run left, then follows the store. Resolves when that is done; a failed read leaves the store as it is. */
        start: async (): Promise<void> => {
            tail = load();
            await tail;
        },
        stop: (): void => {
            isStopped = true;
            unsubscribe?.();
        },
        /** Resolves when everything asked for so far was written, or failed to be, a message from before the phone was read included. */
        whenWritten: async (): Promise<void> => {
            let awaited: Promise<void> | undefined;

            while (awaited !== tail) {
                awaited = tail;
                // eslint-disable-next-line no-await-in-loop -- what was asked for meanwhile is waited for in its turn
                await awaited;
            }
        },
    };
};

/** The app's one keeper: bound to the signed-in account's cache, and asked by a send before its request goes out. */
export const unsentKeeper = (() => {
    let current: ReturnType<typeof keepUnsentPrompts> | undefined;

    return {
        /** Follows the app's store into this account's storage until the returned function runs. */
        bind: async (storage: UnsentStorage): Promise<() => void> => {
            const keeper = keepUnsentPrompts({ storage, store: returnedPrompts });

            current?.stop();
            current = keeper;
            await keeper.start();

            return () => {
                keeper.stop();

                if (current === keeper) {
                    current = undefined;
                }
            };
        },
        whenWritten: async (): Promise<void> => await current?.whenWritten(),
    };
})();

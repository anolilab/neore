import { parseNotTypedDraft } from "@neore/backend/not-typed-text";

import type { StoredPrompt } from "@/offline/types";

import type { SentFile } from "./attachments/attachment-list";
import type { ReturnedPrompt, ReturnedPrompts, UnsentEntry } from "./returned-prompts";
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
        // eslint-disable-next-line unicorn/no-null -- `null` is an item without an id (`ReturnedPrompt`)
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

/** Messages kept on the phone at once; the oldest go first. Each one's size is bounded too (`MAX_KEPT_PROMPT_CHARS`). */
export const MAX_UNSENT_PROMPTS = 50;

/** The records as they lie on the phone. One on its way is written as what it is once the app is gone: perhaps sent, and never confirmed. */
const rowsOf = (entries: ReadonlyArray<UnsentEntry>): ReadonlyArray<StoredPrompt> =>
    entries
        .filter(({ item }) => item.memoryOnly === undefined)
        .toSorted((a, b) => a.createdAt - b.createdAt)
        .slice(-MAX_UNSENT_PROMPTS)
        .map(({ chat, createdAt, item: { id, ...item }, state }) => {
            return { chatKey: chat, createdAt, id, value: JSON.stringify(state === "settled" ? item : { ...item, mayHaveBeenSent: true, reason: APP_CLOSED_MESSAGE }) };
        });

/**
 * Copies the records of the messages that did not go out to the phone, so an app that is killed loses none: those on their way, and those
 * given back. The store alone decides what there is (`returned-prompts.ts`); the phone follows each change of it, and the store is told what
 * the phone holds. A message the store marks `memoryOnly` (it holds a secret, or is too long) is never written.
 *
 * After a start they are shown again in their chats, and nothing is sent: each waits for its person, under the id its last send used.
 */
export const keepUnsentPrompts = ({ storage, store }: { storage: Promise<UnsentStorage>; store: ReturnedPrompts }) => {
    // What the phone holds, changed only by a write that went through: a failed one is made again, and a row is never forgotten there.
    const onPhone = new Map<string, StoredPrompt>();
    let isRead = false;
    let isStopped = false;

    const readPhone = async (): Promise<void> => {
        const { loadUnsentPrompts } = await storage;
        const rows = await loadUnsentPrompts();

        if (isStopped) {
            return;
        }

        isRead = true;

        for (const row of rows) {
            onPhone.set(row.id, row);
        }

        store.restore(
            rows.flatMap((row) => {
                const item = readPrompt(row);

                return item === undefined ? [] : [{ chat: row.chatKey, createdAt: row.createdAt, item }];
            }),
        );
    };

    const writePhone = async (): Promise<void> => {
        const rows = rowsOf(store.entries());
        const ids = new Set(rows.map(({ id }) => id));
        const removedIds = [...onPhone].map(([id]) => id).filter((id) => !ids.has(id));
        const saved = rows.filter(({ chatKey, id, value }) => {
            const before = onPhone.get(id);

            return before?.value !== value || before.chatKey !== chatKey;
        });

        if (removedIds.length === 0 && saved.length === 0) {
            return;
        }

        const { saveUnsentPrompts } = await storage;

        await saveUnsentPrompts({ removedIds, saved });

        for (const id of removedIds) {
            onPhone.delete(id);
        }

        for (const row of saved) {
            onPhone.set(row.id, row);
        }
    };

    const follow = async (before: Promise<void>): Promise<void> => {
        await before;

        if (isStopped) {
            return;
        }

        try {
            // Tried with every change until it goes through: rows nobody read would stay there after their chats are locked or deleted.
            if (!isRead) {
                await readPhone();
            }

            await writePhone();
        } catch {
            // Still in memory, and the store says which messages the phone does not hold. The next change tries again.
        }

        if (!isStopped) {
            store.setKept(new Set(onPhone.keys()));
        }
    };

    // The steps on the phone, one after another, each from the store as it is by then.
    let tail = follow(Promise.resolve());
    const unsubscribe = store.subscribe(() => {
        tail = follow(tail);
    });

    return {
        /** Resolves once what an earlier run left is shown again, or could not be read. */
        started: tail,
        stop: (): void => {
            isStopped = true;
            unsubscribe();
        },
        /** Resolves when everything asked for so far was written, or failed to be. */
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
        /**
         * Follows the app's store into this account's storage, from now on: `storage` may still be opening, and a send waits for it. One that
         * does not open keeps nothing, and holds no send up.
         */
        bind: (storage: Promise<UnsentStorage>): Pick<ReturnType<typeof keepUnsentPrompts>, "started" | "stop"> => {
            current?.stop();

            const keeper = keepUnsentPrompts({ storage, store: returnedPrompts });

            current = keeper;

            return keeper;
        },
        /** The account leaves: its messages go, and a read of the phone still under way brings none of them back. */
        signOut: (): void => {
            current?.stop();
            returnedPrompts.clear();
        },
        whenWritten: async (): Promise<void> => await current?.whenWritten(),
    };
})();

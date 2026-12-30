import { parseNotTypedDraft } from "@neore/backend/not-typed-text";
import type { RecentSearch } from "@neore/client-runtime";
import { parseRecentSearches } from "@neore/client-runtime";

import { ATTACHMENT_LABEL } from "../chat/message-parts";
import { NEW_CHAT_DRAFT_KEY } from "../chat/saved-draft";
import { attachKept, attachStandIn, letGoOfKept } from "./kept-file";
import type { SqlDatabase, SqlParameter as SqlParametereter } from "./sql";
import type { CachedCollection, CachedMessage, CachedStatus, CachedThread, CollectionRow, MessageRow, SavedDraft, StatusRow, StoredPrompt, ThreadRow } from "./types";

export const MAX_MESSAGES_PER_THREAD = 50;
export const MAX_THREADS_WITH_MESSAGES = 20;
/** The list screen pages in 100 at a time; older rows past this are evicted, not deleted from the server. */
export const MAX_CACHED_THREADS = 200;
export const MAX_CACHED_STATUSES = 100;
/** Unsent messages kept at once; the oldest go first. */
export const MAX_SAVED_DRAFTS = 50;

/**
 * How long a message that did not go out is kept from its first send: long enough to come back to a chat, and far inside the year the server remembers the id
 * of a send it took (`CHAT_START_SAVED_TTL_MS`, the coding agents' `SEND_CLAIM_TTL_MS`), so a late Resend of one is still told so and never saved twice.
 */
export const UNSENT_PROMPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cache_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cached_threads (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    runner TEXT,
    updated_at INTEGER NOT NULL,
    synced_at INTEGER NOT NULL,
    awaiting_input TEXT,
    last_reply_at INTEGER,
    last_viewed_at INTEGER,
    snoozed_until INTEGER,
    collection_id TEXT,
    input_needed_until INTEGER,
    snooze_pull_request_since INTEGER
);
CREATE TABLE IF NOT EXISTS cached_collections (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    pinned_at INTEGER,
    updated_at INTEGER NOT NULL,
    synced_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cached_messages (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    share_text TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    synced_at INTEGER NOT NULL,
    is_own INTEGER
);
CREATE INDEX IF NOT EXISTS cached_messages_by_thread ON cached_messages (thread_id, created_at);
CREATE TABLE IF NOT EXISTS cached_statuses (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    thread_id TEXT,
    last_seen_at INTEGER,
    updated_at INTEGER NOT NULL,
    synced_at INTEGER NOT NULL
);
`;

/** SQL has NULL where the app has `undefined`. */
// eslint-disable-next-line unicorn/no-null -- the one place `undefined` becomes a NULL column
const orNull = <T extends number | string>(value: T | undefined): T | null => value ?? null;

const TABLES = ["cached_messages", "cached_statuses", "cached_threads", "cached_collections", "cache_meta"] as const;
const KEPT_TABLES = ["chat_drafts", "unsent_prompts", "kept_meta"] as const;

/** The tables versions five to seven held in the cache file, with their columns: their rows move to `kept`. */
const MOVED_TABLES = [
    ["chat_drafts", "chat_key, text, draft_from, updated_at"],
    ["unsent_prompts", "id, chat_key, created_at, value"],
] as const;

/**
 * Stored in the file (`PRAGMA user_version`). A file written under an older version is only a cache: unless setUp
 * has a step for that version, its tables are dropped and recreated. Bump it whenever SCHEMA changes.
 */
const SCHEMA_VERSION = 9;

/** Older versions whose saved chats stay: `setUp` adds the columns they lack, and `SCHEMA` the tables. */
const VERSIONS_KEPT: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6, 7, 8]);

/** Columns versions three, four and six added to the saved chats, all nullable: a chat saved before them reads as having none of that state. */
const ADDED_THREAD_COLUMNS: ReadonlyArray<readonly [name: string, type: "INTEGER" | "TEXT"]> = [
    ["awaiting_input", "TEXT"],
    ["last_reply_at", "INTEGER"],
    ["last_viewed_at", "INTEGER"],
    ["snoozed_until", "INTEGER"],
    ["collection_id", "TEXT"],
    ["input_needed_until", "INTEGER"],
    ["snooze_pull_request_since", "INTEGER"],
];

/** Adds the columns a table of an older version lacks. A file without the table gets it whole from SCHEMA. */
const addMissingColumns = async (database: SqlDatabase, table: "cached_messages" | "cached_threads", added: typeof ADDED_THREAD_COLUMNS): Promise<void> => {
    const columns = await database.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);

    for (const [name, type] of added) {
        if (columns.length > 0 && columns.every((column) => column.name !== name)) {
            // eslint-disable-next-line no-await-in-loop -- one statement after the other
            await database.execAsync(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
        }
    }
};

/** The key in `cache_meta` that holds when the saved collection list was read. */
const COLLECTIONS_SYNCED_KEY = "collections_synced_at";

/** The key in `kept_meta` that holds the account's last chat searches, as JSON. */
const RECENT_SEARCHES_KEY = "recent_searches";

/** The version guard of every upsert: a row is replaced only by a copy that is at least as new. */
const newerThan = (table: string) =>
    `WHERE excluded.updated_at > ${table}.updated_at OR (excluded.updated_at = ${table}.updated_at AND excluded.synced_at >= ${table}.synced_at)`;

/**
 * A row saved before the share text column or the own-message column existed holds NULL there, whatever its stamps say: a live copy
 * replaces it. Its old stamps could outrank a live read after the device clock moved back. Rows saved since always hold a value, so a
 * current empty share text is kept by the normal stamp rule.
 */
const FILLS_LEGACY_COLUMNS = "OR cached_messages.share_text IS NULL OR cached_messages.is_own IS NULL";

const MESSAGE_ROW_VALUES = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** The placeholders of `count` (at least one) message rows in one upsert. */
const messageRowValues = (count: number): string => MESSAGE_ROW_VALUES + `, ${MESSAGE_ROW_VALUES}`.repeat(count - 1);

/** A message as a save takes it: with the start time of the read it came from, when it is not the save's own. */
type SavedMessage = CachedMessage & { syncedAt?: number };

/** The text, a voice note's words, and a label for each file, which a saved copy cannot show: the addresses end within a day, and none may lie on the phone. */
const savedTextOf = ({ files = [], text, voiceTranscript }: SavedMessage): string => [text, voiceTranscript, ...files.map(() => ATTACHMENT_LABEL)].filter(Boolean).join("\n");

/** One message row's values, in the column order of the upsert. The message's own read time wins over the save's. */
const messageRowParams = (message: SavedMessage, threadId: string, syncedAt: number): SqlParametereter[] => [
    message.id,
    threadId,
    message.role,
    savedTextOf(message),
    message.shareText,
    message.status,
    message.createdAt,
    message.updatedAt ?? message.createdAt,
    message.syncedAt ?? syncedAt,
    message.isOwn === true ? 1 : 0,
];

/** The values of a chunk of message rows, row after row. */
const messageRowsParams = (messages: ReadonlyArray<SavedMessage>, threadId: string, syncedAt: number): SqlParametereter[] =>
    messages.flatMap((message) => messageRowParams(message, threadId, syncedAt));

/** Message rows per upsert statement: 99 rows of 10 values stay under SQLite's oldest limit of 999 bound values. */
const MESSAGE_ROWS_PER_STATEMENT = 99;

const RECENT_THREAD_IDS = `SELECT id FROM cached_threads ORDER BY updated_at DESC, id DESC LIMIT ${MAX_THREADS_WITH_MESSAGES}`;

interface ThreadSql {
    awaiting_input: string | null;
    collection_id: string | null;
    id: string;
    input_needed_until: number | null;
    last_reply_at: number | null;
    last_viewed_at: number | null;
    runner: string | null;
    snooze_pull_request_since: number | null;
    snoozed_until: number | null;
    status: string;
    synced_at: number;
    title: string;
    updated_at: number;
}

interface CollectionSql {
    color: string;
    id: string;
    name: string;
    pinned_at: number | null;
    synced_at: number;
    updated_at: number;
}

interface MessageSql {
    created_at: number;
    id: string;
    is_own: number | null;
    role: string;
    share_text: string | null;
    status: string;
    synced_at: number;
    text: string;
    thread_id: string;
    updated_at: number;
}

interface StatusSql {
    id: string;
    kind: string;
    label: string;
    last_seen_at: number | null;
    status: string;
    synced_at: number;
    thread_id: string | null;
    updated_at: number;
}

export interface SaveOptions {
    /** When the read that produced these rows STARTED. A later save of an older read then loses to a newer one; defaults to the save time. */
    syncedAt?: number;
}

/** One signed-in account's view of the cache. Once the account signs out or another binds, every call does nothing. */
export interface ScopedCache {
    /**
     * Changes the account's last chat searches and gives the new list. Read and written in one turn, so two changes made at once both
     * count. They live here because this storage is the account's alone and is emptied first on sign-out.
     */
    changeRecentSearches: (change: (searches: ReadonlyArray<RecentSearch>) => ReadonlyArray<RecentSearch>) => Promise<ReadonlyArray<RecentSearch>>;

    /**
     * Removes threads, their messages and their statuses. For a thread the server reports as locked after it was saved:
     * that is a positive signal, unlike a thread merely missing from a page.
     */
    forgetThreads: (threadIds: ReadonlyArray<string>) => Promise<void>;
    loadCollections: () => Promise<CollectionRow[]>;
    /** The unsent words of a chat (or of the new chat, `chatKey` `new`), or `undefined` when there are none. */
    loadDraft: (chatKey: string) => Promise<SavedDraft | undefined>;
    loadMessages: (threadId: string) => Promise<MessageRow[]>;
    /** The chats anything is saved of: the list, chats opened from elsewhere, whose messages alone are here, and those with a draft. */
    loadSavedIds: () => Promise<string[]>;
    loadStatuses: () => Promise<StatusRow[]>;
    loadThreads: () => Promise<ThreadRow[]>;
    /** The messages that did not go out, oldest first; one older than {@link UNSENT_PROMPT_TTL_MS} is removed. */
    loadUnsentPrompts: () => Promise<StoredPrompt[]>;

    /**
     * Removes the threads a COMPLETE, successful list read (one that reached the end) no longer contains: deleted,
     * or no longer shared. `readStartedAt` is when that read began; a thread saved by a read that began later is
     * newer than this answer and stays. Never call it for a partial page.
     */
    pruneThreads: (liveThreadIds: ReadonlyArray<string>, options: { readStartedAt: number }) => Promise<void>;

    /**
     * Replaces the saved collection list with one live answer. The answer holds every collection the person has (at most 20), so
     * a collection missing from it is gone: unlike the chats, the list is replaced whole. A read that started before the saved
     * list's own read is older and changes nothing.
     */
    saveCollections: (collections: ReadonlyArray<CachedCollection>, options?: SaveOptions) => Promise<void>;

    /** Keeps the chat's unsent words; `undefined` (an empty box) removes them. */
    saveDraft: (chatKey: string, draft: SavedDraft | undefined) => Promise<void>;

    /**
     * Saves messages. A message that carries its own `syncedAt` (when the read it came from started) is stamped with
     * that, not with `options.syncedAt`: rows of different reads saved together keep their own times, so an older read's
     * copy never looks newer than a later read's.
     */
    saveMessages: (threadId: string, messages: ReadonlyArray<CachedMessage & { syncedAt?: number }>, options?: SaveOptions) => Promise<void>;
    saveStatuses: (statuses: ReadonlyArray<CachedStatus>, options?: SaveOptions) => Promise<void>;
    saveThreads: (threads: ReadonlyArray<CachedThread>, options?: SaveOptions) => Promise<void>;
    /** Keeps messages that did not go out, and removes those that did or were dropped, in one step. */
    saveUnsentPrompts: (changes: { removedIds: ReadonlyArray<string>; saved: ReadonlyArray<StoredPrompt> }) => Promise<void>;

    /**
     * Takes the saved chats a first list read does not list out of their collection: that read lists every chat that is in one, so
     * these are in none now. Taking a chat out moves no stamp, so a save could not do it. A chat saved by a read that began later
     * is newer than this answer and stays as it is.
     */
    unfileThreads: (liveThreadIds: ReadonlyArray<string>, options: { readStartedAt: number }) => Promise<void>;
}

export interface OfflineCache {
    /** Makes `userId` the cache's account. Rows another account left behind are emptied first. */
    bindOwner: (userId: string) => Promise<void>;
    /** Empties every table and unbinds the account. Sign-out calls this. */
    clear: () => Promise<void>;
    forOwner: (userId: string) => ScopedCache;
}

/**
 * The read-only cache. Every row carries `syncedAt`, a save never replaces a newer row, and a save that omits a
 * row never deletes it. Nothing here is sent later by the app: a draft and a message that did not go out wait for their person.
 *
 * What is a copy of nothing lies in a second file, attached as `kept` (`kept-file.ts`). No transaction writes both files: the system may
 * delete the cache file, and with it the journal that would undo a half-written one in `kept`.
 */
export const createOfflineCache = (database: SqlDatabase, { now = Date.now }: { now?: () => number } = {}): OfflineCache => {
    let owner: string | undefined;
    // One operation at a time, in call order, so a clear lands after the saves it follows and before the ones after it.
    let tail: Promise<unknown> = Promise.resolve();
    let ready: Promise<void> | undefined;
    // Whether `kept` is the file on the phone. Without it the drafts are in memory, or where an earlier version left them in the cache file.
    let hasKept = false;

    const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
        const run = async () => {
            await tail;

            return task();
        };
        const result = run();

        // The caller sees a failure; the next operation only waits for this one to end.
        tail = (async () => {
            try {
                await result;
            } catch {
                // Reported through `result`.
            }
        })();

        return result;
    };

    /** Moves what an earlier version kept in the cache file. Copied first and dropped after, so an app killed in between copies again and loses nothing. */
    const moveToKept = async () => {
        await database.withTransactionAsync(async () => {
            for (const [table, columns] of MOVED_TABLES) {
                // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                const [held] = await database.getAllAsync("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name = ?", [table]);

                if (held !== undefined) {
                    // eslint-disable-next-line no-await-in-loop -- as above
                    await database.runAsync(`INSERT OR IGNORE INTO kept.${table} (${columns}) SELECT ${columns} FROM main.${table}`);
                }
            }

            await database.runAsync("INSERT OR IGNORE INTO kept.kept_meta (key, value) SELECT key, value FROM main.cache_meta WHERE key IN ('owner', ?)", [
                RECENT_SEARCHES_KEY,
            ]);
        });

        await database.runAsync("DELETE FROM main.cache_meta WHERE key = ?", [RECENT_SEARCHES_KEY]);

        for (const [table] of MOVED_TABLES) {
            // eslint-disable-next-line no-await-in-loop -- one statement after the other
            await database.execAsync(`DROP TABLE IF EXISTS main.${table}`);
        }
    };

    /** After a step on the second file failed: goes on without that file until the app starts again, and leaves it as it is. */
    const goWithoutKept = async (error: unknown) => {
        hasKept = false;
        await letGoOfKept(database);
        await attachStandIn(database, error);
    };

    const openKept = async () => {
        hasKept = await attachKept(database);

        if (!hasKept) {
            return;
        }

        // At every start, not once: an earlier one may have had to go without the second file.
        try {
            await moveToKept();
        } catch (error) {
            await goWithoutKept(error);
        }
    };

    const setUp = async () => {
        // Deleted rows are overwritten, not left in free pages: a signed-out account's chats must not be recoverable
        // from the files. Per connection, so it is set on every open; it applies to the attached file too.
        await database.execAsync("PRAGMA secure_delete = ON");

        const [stored] = await database.getAllAsync<{ user_version: number }>("PRAGMA user_version");

        const version = stored?.user_version;

        if (version === 1) {
            // Version one has the same tables without the share text column. Add the column and keep the saved chats: their
            // share text is empty until a read replaces them, so they offer no share button in the meantime.
            const columns = await database.getAllAsync<{ name: string }>("PRAGMA table_info(cached_messages)");

            if (columns.every((column) => column.name !== "share_text")) {
                // Nullable with no default: the saved rows read as NULL, which marks them as having no share text yet.
                await database.execAsync("ALTER TABLE cached_messages ADD COLUMN share_text TEXT");
            }
        }

        if (version !== undefined && VERSIONS_KEPT.has(version)) {
            // They lack some or all of the chat state columns, and the one that says whose a message is. Add those and keep the saved chats: they
            // read as uncollected, not asking and not snoozed, and their messages as nobody's own, until a live read replaces them. The
            // collection table comes from SCHEMA below.
            await addMissingColumns(database, "cached_threads", ADDED_THREAD_COLUMNS);
            await addMissingColumns(database, "cached_messages", [["is_own", "INTEGER"]]);
        } else if (version !== SCHEMA_VERSION) {
            for (const table of TABLES) {
                // eslint-disable-next-line no-await-in-loop -- one statement after the other
                await database.execAsync(`DROP TABLE IF EXISTS ${table}`);
            }

            await database.execAsync("DROP INDEX IF EXISTS cached_messages_by_thread");
        }

        await database.execAsync(SCHEMA);
        await openKept();

        // Last, so a setup that died half-way is run again from the start.
        await database.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    };

    const open = async () => {
        ready ??= setUp();

        try {
            await ready;
        } catch (error) {
            // A setup that failed once (a full disk, a locked file) must not fail every later call, `clear()` included.
            ready = undefined;

            throw error;
        }
    };

    const emptyTables = async (tables: ReadonlyArray<string>) => {
        await database.withTransactionAsync(async () => {
            for (const table of tables) {
                // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                await database.runAsync(`DELETE FROM ${table}`);
            }
        });
    };

    /** Empties the second file, or deletes it when that cannot be done: a sign-out leaves nothing of it. */
    const emptyKept = async () => {
        try {
            await open();
            await emptyTables(KEPT_TABLES);
            await database.execAsync("VACUUM kept");
        } catch {
            hasKept = false;
        }

        if (hasKept) {
            return;
        }

        // The next use attaches a new one.
        ready = undefined;

        try {
            await letGoOfKept(database);
        } catch {
            // Nothing is attached when the cache file itself did not open.
        }

        await database.kept.remove();
    };

    /** Both files, the second one also when the first fails. */
    const wipe = async () => {
        try {
            await emptyTables(KEPT_TABLES);
        } finally {
            await emptyTables(TABLES);
        }
    };

    /**
     * Messages are kept for the most recent threads only. A thread the list has not stored yet (a chat started on this
     * phone) is kept too, within the same count, until the list save either lists it or evicts it.
     */
    const keepsMessagesOf = async (threadId: string): Promise<boolean> => {
        const recent = await database.getAllAsync<{ id: string }>(RECENT_THREAD_IDS);

        if (recent.some((row) => row.id === threadId)) {
            return true;
        }

        const [listed] = await database.getAllAsync<{ id: string }>("SELECT id FROM cached_threads WHERE id = ?", [threadId]);

        if (listed !== undefined) {
            return false;
        }

        const unlisted = await database.getAllAsync<{ thread_id: string }>(
            "SELECT DISTINCT thread_id FROM cached_messages WHERE thread_id NOT IN (SELECT id FROM cached_threads)",
        );

        return unlisted.some((row) => row.thread_id === threadId) || unlisted.length < MAX_THREADS_WITH_MESSAGES;
    };

    /**
     * A chat the server refuses, locks or deletes keeps no unsent words either. Its messages that did not go out are the store's to drop
     * (`returned-prompts.ts`), and `unsent-keeper.ts` takes them off the phone then.
     */
    const removeThreads = async (threadIds: ReadonlyArray<string>) => {
        const marks = threadIds.map(() => "?").join(", ");

        try {
            await database.runAsync(`DELETE FROM chat_drafts WHERE chat_key IN (${marks})`, [...threadIds]);
        } finally {
            await database.withTransactionAsync(async () => {
                await database.runAsync(`DELETE FROM cached_messages WHERE thread_id IN (${marks})`, [...threadIds]);
                await database.runAsync(`DELETE FROM cached_statuses WHERE thread_id IN (${marks})`, [...threadIds]);
                await database.runAsync(`DELETE FROM cached_threads WHERE id IN (${marks})`, [...threadIds]);
            });
        }
    };

    const forOwner = (userId: string): ScopedCache => {
        const scoped = async <T>(fallback: T, task: () => Promise<T>): Promise<T> =>
            enqueue(async () => {
                if (owner !== userId) {
                    return fallback;
                }

                await open();

                return task();
            });

        return {
            changeRecentSearches: (change) =>
                scoped<ReadonlyArray<RecentSearch>>([], async () => {
                    const [stored] = await database.getAllAsync<{ value: string }>("SELECT value FROM kept_meta WHERE key = ?", [RECENT_SEARCHES_KEY]);
                    const searches = parseRecentSearches(stored?.value);
                    const next = change(searches);

                    if (next !== searches) {
                        await database.runAsync(
                            "INSERT INTO kept_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            [RECENT_SEARCHES_KEY, JSON.stringify(next)],
                        );
                    }

                    return next;
                }),
            forgetThreads: (threadIds) =>
                scoped<undefined>(undefined, async () => {
                    await removeThreads(threadIds);
                }),
            loadCollections: () =>
                scoped<CollectionRow[]>([], async () => {
                    const rows = await database.getAllAsync<CollectionSql>("SELECT * FROM cached_collections ORDER BY updated_at ASC, id ASC");

                    return rows.map((row) => {
                        return {
                            color: row.color,
                            id: row.id,
                            name: row.name,
                            syncedAt: row.synced_at,
                            updatedAt: row.updated_at,
                            ...row.pinned_at !== null && { pinnedAt: row.pinned_at },
                        };
                    });
                }),
            loadDraft: (chatKey) =>
                scoped<SavedDraft | undefined>(undefined, async () => {
                    const [row] = await database.getAllAsync<{ draft_from: string | null; text: string }>(
                        "SELECT text, draft_from FROM chat_drafts WHERE chat_key = ?",
                        [chatKey],
                    );

                    if (row === undefined || row.text === "") {
                        return undefined;
                    }

                    const draftFrom = parseNotTypedDraft(row.draft_from ?? undefined);

                    return { text: row.text, ...draftFrom !== null && draftFrom !== undefined && { draftFrom } };
                }),
            loadMessages: (threadId) =>
                scoped<MessageRow[]>([], async () => {
                    const rows = await database.getAllAsync<MessageSql>("SELECT * FROM cached_messages WHERE thread_id = ? ORDER BY created_at ASC, id ASC", [
                        threadId,
                    ]);

                    return rows.map((row) => {
                        return {
                            createdAt: row.created_at,
                            id: row.id,
                            ...row.is_own === 1 && { isOwn: true as const },
                            role: row.role,
                            shareText: row.share_text ?? "",
                            status: row.status,
                            syncedAt: row.synced_at,
                            text: row.text,
                            threadId: row.thread_id,
                            updatedAt: row.updated_at,
                        };
                    });
                }),
            loadSavedIds: () =>
                scoped<string[]>([], async () => {
                    const rows = await database.getAllAsync<{ id: string }>(
                        "SELECT id FROM cached_threads UNION SELECT thread_id FROM cached_messages UNION SELECT thread_id FROM cached_statuses WHERE thread_id IS NOT NULL UNION SELECT chat_key FROM chat_drafts WHERE chat_key <> ?",
                        [NEW_CHAT_DRAFT_KEY],
                    );

                    return rows.map((row) => row.id);
                }),
            loadStatuses: () =>
                scoped<StatusRow[]>([], async () => {
                    const rows = await database.getAllAsync<StatusSql>("SELECT * FROM cached_statuses ORDER BY updated_at DESC, id DESC");

                    return rows.map((row) => {
                        return {
                            id: row.id,
                            kind: row.kind === "worker" ? "worker" : "host",
                            label: row.label,
                            status: row.status,
                            syncedAt: row.synced_at,
                            ...row.last_seen_at !== null && { lastSeenAt: row.last_seen_at },
                            ...row.thread_id !== null && { threadId: row.thread_id },
                            updatedAt: row.updated_at,
                        };
                    });
                }),
            loadThreads: () =>
                scoped<ThreadRow[]>([], async () => {
                    const rows = await database.getAllAsync<ThreadSql>("SELECT * FROM cached_threads ORDER BY updated_at DESC, id DESC");

                    return rows.map((row) => {
                        return {
                            id: row.id,
                            status: row.status,
                            syncedAt: row.synced_at,
                            title: row.title,
                            updatedAt: row.updated_at,
                            ...row.awaiting_input !== null && { awaitingInput: row.awaiting_input === "question" ? ("question" as const) : ("approval" as const) },
                            ...row.collection_id !== null && { collectionId: row.collection_id },
                            ...row.input_needed_until !== null && { inputNeededUntil: row.input_needed_until },
                            ...row.last_reply_at !== null && { lastReplyAt: row.last_reply_at },
                            ...row.last_viewed_at !== null && { lastViewedAt: row.last_viewed_at },
                            ...row.runner === "host" && { runner: "host" as const },
                            ...row.snoozed_until !== null && { snoozedUntil: row.snoozed_until },
                            ...row.snooze_pull_request_since !== null && { snoozePullRequestSince: row.snooze_pull_request_since },
                        };
                    });
                }),
            loadUnsentPrompts: () =>
                scoped<StoredPrompt[]>([], async () => {
                    await database.runAsync("DELETE FROM unsent_prompts WHERE created_at < ?", [now() - UNSENT_PROMPT_TTL_MS]);

                    const rows = await database.getAllAsync<{ chat_key: string; created_at: number; id: string; value: string }>(
                        "SELECT * FROM unsent_prompts ORDER BY created_at ASC, rowid ASC",
                    );

                    return rows.map((row) => {
                        return {
                            chatKey: row.chat_key,
                            createdAt: row.created_at,
                            id: row.id,
                            value: row.value,
                        };
                    });
                }),
            pruneThreads: (liveThreadIds, { readStartedAt }) =>
                scoped<undefined>(undefined, async () => {
                    const marks = liveThreadIds.map(() => "?").join(", ");
                    const missing = await database.getAllAsync<{ id: string }>(
                        `SELECT id FROM cached_threads WHERE synced_at <= ? AND id NOT IN (${marks})`,
                        [readStartedAt, ...liveThreadIds],
                    );

                    await removeThreads(missing.map(({ id }) => id));
                }),
            saveCollections: (collections, options) =>
                scoped<undefined>(undefined, async () => {
                    const syncedAt = options?.syncedAt ?? now();

                    await database.withTransactionAsync(async () => {
                        const [stored] = await database.getAllAsync<{ value: string }>("SELECT value FROM cache_meta WHERE key = ?", [COLLECTIONS_SYNCED_KEY]);

                        // A read that began before the saved list's read is older: it must not bring back a collection deleted since.
                        if (stored !== undefined && Number(stored.value) > syncedAt) {
                            return;
                        }

                        await database.runAsync("DELETE FROM cached_collections");

                        for (const collection of collections) {
                            // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                            await database.runAsync(
                                "INSERT INTO cached_collections (id, name, color, pinned_at, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)",
                                [collection.id, collection.name, collection.color, orNull(collection.pinnedAt), collection.updatedAt, syncedAt],
                            );
                        }

                        await database.runAsync(
                            "INSERT INTO cache_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            [COLLECTIONS_SYNCED_KEY, String(syncedAt)],
                        );
                    });
                }),
            saveDraft: (chatKey, draft) =>
                scoped<undefined>(undefined, async () => {
                    if (draft === undefined || draft.text === "") {
                        await database.runAsync("DELETE FROM chat_drafts WHERE chat_key = ?", [chatKey]);

                        return;
                    }

                    await database.withTransactionAsync(async () => {
                        await database.runAsync(
                            `INSERT INTO chat_drafts (chat_key, text, draft_from, updated_at) VALUES (?, ?, ?, ?)
                             ON CONFLICT(chat_key) DO UPDATE SET text = excluded.text, draft_from = excluded.draft_from, updated_at = excluded.updated_at`,
                            [chatKey, draft.text, orNull(draft.draftFrom), now()],
                        );
                        await database.runAsync(
                            `DELETE FROM chat_drafts WHERE chat_key NOT IN (SELECT chat_key FROM chat_drafts ORDER BY updated_at DESC, chat_key DESC LIMIT ${MAX_SAVED_DRAFTS})`,
                        );
                    });
                }),
            saveMessages: (threadId, messages, options) =>
                scoped<undefined>(undefined, async () => {
                    if (!await keepsMessagesOf(threadId)) {
                        return;
                    }

                    const syncedAt = options?.syncedAt ?? now();

                    await database.withTransactionAsync(async () => {
                        // One statement per chunk of rows, not one per row: a read saves up to 50 messages, and each
                        // statement is a call across to the native database.
                        for (let start = 0; start < messages.length; start += MESSAGE_ROWS_PER_STATEMENT) {
                            const chunk = messages.slice(start, start + MESSAGE_ROWS_PER_STATEMENT);
                            const params = messageRowsParams(chunk, threadId, syncedAt);

                            // Each row is upserted on its own terms, as before: the guard compares it with the stored copy.
                            // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                            await database.runAsync(
                                `INSERT INTO cached_messages (id, thread_id, role, text, share_text, status, created_at, updated_at, synced_at, is_own) VALUES ${messageRowValues(chunk.length)}
                                 ON CONFLICT(id) DO UPDATE SET role = excluded.role, text = excluded.text, share_text = excluded.share_text, status = excluded.status, created_at = excluded.created_at,
                                     updated_at = excluded.updated_at, synced_at = excluded.synced_at, is_own = excluded.is_own
                                 ${newerThan("cached_messages")} ${FILLS_LEGACY_COLUMNS}`,
                                params,
                            );
                        }

                        await database.runAsync(
                            `DELETE FROM cached_messages WHERE thread_id = ? AND id NOT IN (
                                 SELECT id FROM cached_messages WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ${MAX_MESSAGES_PER_THREAD})`,
                            [threadId, threadId],
                        );
                    });
                }),
            saveStatuses: (statuses, options) =>
                scoped<undefined>(undefined, async () => {
                    const syncedAt = options?.syncedAt ?? now();

                    await database.withTransactionAsync(async () => {
                        for (const row of statuses) {
                            // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                            await database.runAsync(
                                `INSERT INTO cached_statuses (id, kind, label, status, thread_id, last_seen_at, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                                 ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, label = excluded.label, status = excluded.status, thread_id = excluded.thread_id,
                                     last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at, synced_at = excluded.synced_at
                                 ${newerThan("cached_statuses")}`,
                                [row.id, row.kind, row.label, row.status, orNull(row.threadId), orNull(row.lastSeenAt), row.updatedAt, syncedAt],
                            );
                        }

                        // A finished worker run drops out of the live list and would otherwise stay here for good.
                        await database.runAsync(
                            `DELETE FROM cached_statuses WHERE id NOT IN (SELECT id FROM cached_statuses ORDER BY updated_at DESC, id DESC LIMIT ${MAX_CACHED_STATUSES})`,
                        );
                    });
                }),
            saveThreads: (threads, options) =>
                scoped<undefined>(undefined, async () => {
                    const syncedAt = options?.syncedAt ?? now();

                    await database.withTransactionAsync(async () => {
                        for (const thread of threads) {
                            // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                            await database.runAsync(
                                `INSERT INTO cached_threads (id, title, status, runner, updated_at, synced_at, awaiting_input, last_reply_at, last_viewed_at, snoozed_until, collection_id, input_needed_until, snooze_pull_request_since)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                 ON CONFLICT(id) DO UPDATE SET title = excluded.title, status = excluded.status, runner = excluded.runner,
                                     updated_at = excluded.updated_at, synced_at = excluded.synced_at, awaiting_input = excluded.awaiting_input,
                                     last_reply_at = excluded.last_reply_at, last_viewed_at = excluded.last_viewed_at, snoozed_until = excluded.snoozed_until,
                                     collection_id = excluded.collection_id, input_needed_until = excluded.input_needed_until,
                                     snooze_pull_request_since = excluded.snooze_pull_request_since
                                 ${newerThan("cached_threads")}`,
                                [
                                    thread.id,
                                    thread.title,
                                    thread.status,
                                    orNull(thread.runner),
                                    thread.updatedAt,
                                    syncedAt,
                                    orNull(thread.awaitingInput),
                                    orNull(thread.lastReplyAt),
                                    orNull(thread.lastViewedAt),
                                    orNull(thread.snoozedUntil),
                                    orNull(thread.collectionId),
                                    orNull(thread.inputNeededUntil),
                                    orNull(thread.snoozePullRequestSince),
                                ],
                            );
                        }

                        // Eviction keeps the cache bounded. It says nothing about the server: an evicted thread still exists.
                        await database.runAsync(
                            `DELETE FROM cached_threads WHERE id NOT IN (SELECT id FROM cached_threads ORDER BY updated_at DESC, id DESC LIMIT ${MAX_CACHED_THREADS})`,
                        );
                        await database.runAsync(`DELETE FROM cached_messages WHERE thread_id NOT IN (${RECENT_THREAD_IDS})`);
                    });
                }),
            saveUnsentPrompts: ({ removedIds, saved }) =>
                scoped<undefined>(undefined, async () => {
                    await database.withTransactionAsync(async () => {
                        for (const id of removedIds) {
                            // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                            await database.runAsync("DELETE FROM unsent_prompts WHERE id = ?", [id]);
                        }

                        for (const row of saved) {
                            // eslint-disable-next-line no-await-in-loop -- statements of one transaction run in order
                            await database.runAsync(
                                `INSERT INTO unsent_prompts (id, chat_key, created_at, value) VALUES (?, ?, ?, ?)
                                 ON CONFLICT(id) DO UPDATE SET chat_key = excluded.chat_key, value = excluded.value`,
                                [row.id, row.chatKey, row.createdAt, row.value],
                            );
                        }
                    });
                }),
            unfileThreads: (liveThreadIds, { readStartedAt }) =>
                scoped<undefined>(undefined, async () => {
                    const marks = liveThreadIds.map(() => "?").join(", ");

                    await database.runAsync(
                        `UPDATE cached_threads SET collection_id = NULL WHERE collection_id IS NOT NULL AND synced_at <= ? AND id NOT IN (${marks})`,
                        [readStartedAt, ...liveThreadIds],
                    );
                }),
        };
    };

    /** Names the account in both files, once neither holds another's rows. */
    const bind = async (userId: string) => {
        const stored = await database.getAllAsync<{ value: string }>(
            "SELECT value FROM cache_meta WHERE key = 'owner' UNION SELECT value FROM kept_meta WHERE key = 'owner'",
        );

        if (stored.some(({ value }) => value !== userId)) {
            await wipe();
        }

        for (const table of ["kept_meta", "cache_meta"]) {
            // eslint-disable-next-line no-await-in-loop -- one statement after the other
            await database.runAsync(`INSERT INTO ${table} (key, value) VALUES ('owner', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [userId]);
        }
    };

    return {
        bindOwner: (userId) =>
            enqueue(async () => {
                await open();

                try {
                    await bind(userId);
                } catch (error) {
                    if (!hasKept) {
                        throw error;
                    }

                    await goWithoutKept(error);
                    await bind(userId);
                }

                owner = userId;
            }),
        clear: () => {
            // Unbound at once, so a save already on its way from a screen of the old account finds nobody to save for.
            owner = undefined;

            return enqueue(async () => {
                // Again, in order: a bind queued before this clear has run by now and must not outlive it.
                owner = undefined;

                try {
                    await emptyKept();
                } finally {
                    await open();
                    // Both once more: what an earlier version left in the cache file moves to a second file made anew.
                    await wipe();
                    // Outside the wipe's transaction (VACUUM cannot run in one): rewrites the file so it keeps no page of
                    // the old account.
                    await database.execAsync("VACUUM");
                }
            });
        },
        forOwner,
    };
};

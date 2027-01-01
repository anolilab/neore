/**
 * A per-user copy of the sidebar's thread list in `localStorage`, read
 * synchronously so a reload paints the list before the first query answers.
 *
 * It is only ever a placeholder: the caller hands it to the query as
 * `placeholderData`, so it never enters the query cache and the live result
 * replaces it. What is stored is a field-by-field projection of what the sidebar
 * draws — never a spread of the thread document, which carries a share token, the
 * custom system prompt and a summary — and no messages, so no `storage:` ref ever
 * needs signing here. Every storage access is guarded: a disabled, full or
 * corrupt store reads as "no cache".
 */

import { isThreadLocked } from "../thread-lock";

const CACHE_PREFIX = "neore-thread-list:";
const CACHE_VERSION = 2;

/** Keyed by the signed-in user, so one account's list is never read for another. */
const cacheKey = (userId: string): string => `${CACHE_PREFIX}v${CACHE_VERSION}:${userId}`;

/** The keys a previous build wrote one user's list under (versions start at 1). They hold the same titles and must not outlive the account. */
const olderCacheKeys = (userId: string): string[] => Array.from({ length: CACHE_VERSION - 1 }, (_, index) => `${CACHE_PREFIX}v${index + 1}:${userId}`);

const clears = { count: 0 };

/**
 * Writes are refused from the moment a sign-out (or an account removal) starts. The sidebar stays mounted until the page
 * reloads, so a push in that window would otherwise store the list again. Only an actual change of identity lifts the
 * sign-out hold (`observeThreadListUser`), never a mount: a remounted sidebar sees the same user it saw before. A failed
 * sign-out lifts it explicitly, since that session is still alive. A reload starts clean.
 */
const writeHold = { blockedUsers: new Set<string>(), sawNoUser: false, signingOut: false, subject: undefined as string | undefined };

/** The user the module last saw signed in, kept here (not in a hook) so a remount does not read as a new identity. */
const observed: { user: string | undefined } = { user: undefined };

/** Told by the sidebar which user is signed in; lifts a hold only when the identity really changed. */
export const observeThreadListUser = (userId: string | undefined): void => {
    const previous = observed.user;

    observed.user = userId;

    if (!userId) {
        writeHold.sawNoUser = true;

        return;
    }

    if (writeHold.signingOut && (writeHold.sawNoUser || userId !== writeHold.subject)) {
        writeHold.signingOut = false;
    }

    if (previous !== userId) {
        writeHold.blockedUsers.delete(userId);
    }
};

/** Lifts the hold on `userId` (a failed account removal); with no user, every hold (a failed sign-out, or a test reset). */
export const releaseThreadListWrites = (userId?: string): void => {
    if (userId) {
        writeHold.blockedUsers.delete(userId);

        return;
    }

    writeHold.signingOut = false;
    writeHold.blockedUsers.clear();
};

/** Bumped by every clear; a write scheduled before a clear compares it to drop itself. */
export const getThreadListClearGeneration = (): number => clears.count;

/**
 * Calls `listener` when another tab removes `userId`'s stored list, which is what its sign-out does.
 * A full `localStorage.clear()` or another user's key is not this user's sign-out, so neither counts.
 */
export const subscribeToForeignThreadListClears = (userId: string, listener: () => void): (() => void) => {
    const onStorage = (event: StorageEvent) => {
        if (event.key === cacheKey(userId) && event.newValue === null) {
            listener();
        }
    };

    globalThis.addEventListener("storage", onStorage);

    return () => {
        globalThis.removeEventListener("storage", onStorage);
    };
};

type Primitive = boolean | number | string;
type PersistedRecord = Record<string, Primitive | string[]>;

export interface PersistedThreadList {
    /** The person's collected chats, read apart from the page: one can sit past it. */
    collectedThreads: PersistedRecord[];
    pinnedThreads: PersistedRecord[];
    relationships: PersistedRecord[];
    tags: PersistedRecord[];
    temporaryThreads: PersistedRecord[];
    threadCollections: PersistedRecord[];
    threadOrders: PersistedRecord[];
    threads: PersistedRecord[];
}

const THREAD_FIELDS = [
    "_creationTime",
    "_id",
    "autoModel",
    "category",
    "collectionId",
    "createdAt",
    "expiresAt",
    "lastReplyAt",
    "lastUserMessageAt",
    "lockedAt",
    "model",
    "projectId",
    "hostAgentKey",
    "hostAgentLabel",
    "hostDeviceId",
    "runner",
    "source",
    "statelessMode",
    "status",
    "tagIds",
    "title",
    "updatedAt",
] as const;
const PIN_FIELDS = ["_id"] as const;
const ORDER_FIELDS = ["_id", "order"] as const;
const RELATIONSHIP_FIELDS = ["branchPoint", "branchType", "createdAt", "parentThreadId", "threadId"] as const;
const TAG_FIELDS = ["_id", "color", "name", "order"] as const;
const COLLECTION_FIELDS = ["_id", "color", "createdAt", "icon", "name", "pinnedAt", "tinted", "updatedAt"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isPrimitive = (value: unknown): value is Primitive => typeof value === "string" || typeof value === "number" || typeof value === "boolean";

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** A NEW object holding only the listed fields that carry a plain value. */
const pick = (source: unknown, fields: ReadonlyArray<string>): PersistedRecord | undefined => {
    if (!isRecord(source)) {
        return undefined;
    }

    const picked: PersistedRecord = {};

    for (const field of fields) {
        const value = source[field];

        if (isPrimitive(value) || isStringArray(value)) {
            picked[field] = value;
        }
    }

    return picked;
};

const pickAll = (source: unknown, fields: ReadonlyArray<string>): PersistedRecord[] =>
    Array.isArray(source) ? source.map((item) => pick(item, fields)).filter((record) => record !== undefined) : [];

/** A thread row without the title when the chat is locked: a lock set on another device must not be undone by a stored title. */
const pickThread = (source: unknown): PersistedRecord | undefined => {
    const picked = pick(source, THREAD_FIELDS);

    if (picked && isThreadLocked(picked.lockedAt)) {
        delete picked.title;
    }

    // The row names the agent's model after an agent switch; stored flat, since a stored row holds plain values only.
    const agentModel = isRecord(source) && isRecord(source.activeAgent) ? source.activeAgent.model : undefined;

    if (picked && typeof agentModel === "string") {
        picked.activeAgentModel = agentModel;
    }

    return picked;
};

const pickThreads = (source: unknown): PersistedRecord[] =>
    Array.isArray(source) ? source.map((item) => pickThread(item)).filter((record) => record !== undefined) : [];

/** Whether a thread row names a different owner than `userId` (an anonymous row names none). */
const isForeignRow = (row: unknown, userId: string): boolean => isRecord(row) && typeof row.userId === "string" && row.userId !== userId;

/** The sidebar's slice of a `getThreadListData` result, or `undefined` when it is not one or holds another user's rows. */
export const projectThreadList = (data: unknown, userId: string): PersistedThreadList | undefined => {
    if (!isRecord(data) || !isRecord(data.threads) || !Array.isArray(data.threads.page)) {
        return undefined;
    }

    const temporaryPage = isRecord(data.temporaryThreads) ? data.temporaryThreads.page : undefined;

    const collectedPage = Array.isArray(data.collectedThreads) ? data.collectedThreads : [];

    if ([...data.threads.page, ...collectedPage, ...(Array.isArray(temporaryPage) ? temporaryPage : [])].some((row) => isForeignRow(row, userId))) {
        return undefined;
    }

    return {
        collectedThreads: pickThreads(collectedPage),
        pinnedThreads: pickAll(data.pinnedThreads, PIN_FIELDS),
        relationships: pickAll(data.relationships, RELATIONSHIP_FIELDS),
        tags: pickAll(data.tags, TAG_FIELDS),
        // Temporary chats are short-lived by design: the sidebar shows them from live data, and a stored title would outlive the chat.
        temporaryThreads: [],
        threadCollections: pickAll(data.threadCollections, COLLECTION_FIELDS),
        threadOrders: pickAll(data.threadOrders, ORDER_FIELDS),
        threads: pickThreads(data.threads.page).filter((row) => row.expiresAt === undefined),
    };
};

const withActiveAgent = ({ activeAgentModel, ...row }: PersistedRecord): Record<string, unknown> =>
    typeof activeAgentModel === "string" ? { ...row, activeAgent: { model: activeAgentModel } } : row;

/** The query-result shape the sidebar reads, rebuilt from a stored projection. */
export const toThreadListData = (persisted: PersistedThreadList) => {
    return {
        collectedThreads: persisted.collectedThreads.map((row) => withActiveAgent(row)),
        pinnedThreads: persisted.pinnedThreads,
        relationships: persisted.relationships,
        tags: persisted.tags,
        temporaryThreads: { continueCursor: "", isDone: true, page: persisted.temporaryThreads },
        threadCollections: persisted.threadCollections,
        threadOrders: persisted.threadOrders,
        threads: {
            continueCursor: "",
            isDone: true,
            page: persisted.threads.map((row) => withActiveAgent(row)),
        },
    };
};

/** The browser's `localStorage`, or `undefined` on the server or when the browser denies access to it. */
export const getThreadListStorage = (): Storage | undefined => {
    try {
        return globalThis.localStorage ?? undefined;
    } catch {
        return undefined;
    }
};

const FIELD_TYPES: Record<string, (value: unknown) => boolean> = {
    _creationTime: (value) => typeof value === "number",
    _id: (value) => typeof value === "string",
    activeAgentModel: (value) => typeof value === "string",
    autoModel: (value) => typeof value === "boolean",
    branchPoint: (value) => typeof value === "number",
    branchType: (value) => typeof value === "string",
    category: (value) => typeof value === "string",
    collectionId: (value) => typeof value === "string",
    color: (value) => typeof value === "string",
    createdAt: (value) => typeof value === "number",
    expiresAt: (value) => typeof value === "number",
    hostAgentKey: (value) => typeof value === "string",
    hostAgentLabel: (value) => typeof value === "string",
    hostDeviceId: (value) => typeof value === "string",
    icon: (value) => typeof value === "string",
    lastReplyAt: (value) => typeof value === "number",
    lastUserMessageAt: (value) => typeof value === "number",
    lockedAt: (value) => typeof value === "number",
    model: (value) => typeof value === "string",
    name: (value) => typeof value === "string",
    order: (value) => typeof value === "number",
    parentThreadId: (value) => typeof value === "string",
    pinnedAt: (value) => typeof value === "number",
    projectId: (value) => typeof value === "string",
    source: (value) => typeof value === "string",
    runner: (value) => typeof value === "string",
    statelessMode: (value) => typeof value === "boolean",
    status: (value) => typeof value === "string",
    tagIds: isStringArray,
    threadId: (value) => typeof value === "string",
    tinted: (value) => typeof value === "boolean",
    title: (value) => typeof value === "string",
    updatedAt: (value) => typeof value === "number",
};

const REQUIRED_FIELDS: Record<keyof PersistedThreadList, ReadonlyArray<string>> = {
    collectedThreads: ["_id", "status"],
    pinnedThreads: ["_id"],
    relationships: ["parentThreadId", "threadId"],
    tags: ["_id"],
    temporaryThreads: ["_id"],
    threadCollections: ["_id"],
    threadOrders: ["_id"],
    threads: ["_id", "status"],
};

/** Lists a copy written before collections existed lacks: absent reads as empty, never as a corrupt copy. */
const OPTIONAL_LISTS: ReadonlySet<keyof PersistedThreadList> = new Set(["collectedThreads", "threadCollections"]);

const isFiniteNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);

/** Thread rows are grouped by status and creation time; a row without them would be painted as an active chat in "Older". */
const isGroupableThread = (row: Record<string, unknown>): boolean => isFiniteNumber(row.createdAt) || isFiniteNumber(row._creationTime);

/** A stored row is only trusted when it holds its identifying fields and every field has the type the sidebar reads. */
const isPersistedRow = (row: unknown, required: ReadonlyArray<string>): boolean =>
    isRecord(row) && required.every((field) => row[field] !== undefined) && Object.entries(row).every(([field, value]) => FIELD_TYPES[field]?.(value) === true);

const isPersistedThread = (row: unknown): boolean => isPersistedRow(row, REQUIRED_FIELDS.threads) && isGroupableThread(row as Record<string, unknown>);

const isPersistedList = (value: unknown): value is PersistedThreadList =>
    isRecord(value) &&
    (Object.keys(REQUIRED_FIELDS) as (keyof PersistedThreadList)[]).every((name) => {
        const rows = value[name];

        if (rows === undefined && OPTIONAL_LISTS.has(name)) {
            return true;
        }

        return (
            Array.isArray(rows) &&
            rows.every((row) => (name === "threads" || name === "collectedThreads" ? isPersistedThread(row) : isPersistedRow(row, REQUIRED_FIELDS[name])))
        );
    });

/**
 * The stored list for `userId`. A missing user, a missing entry, or one that is
 * corrupt, of another version or written for someone else reads as `undefined`
 * (and is removed), so the caller falls back to the network.
 */
export const readThreadListCache = (userId: string | undefined, storage: Storage | undefined = getThreadListStorage()): PersistedThreadList | undefined => {
    if (!userId || !storage) {
        return undefined;
    }

    try {
        for (const key of olderCacheKeys(userId)) {
            storage.removeItem(key);
        }

        const raw = storage.getItem(cacheKey(userId));

        if (raw === null) {
            return undefined;
        }

        const entry: unknown = JSON.parse(raw);

        if (isRecord(entry) && entry.v === CACHE_VERSION && entry.userId === userId && isPersistedList(entry.data)) {
            // An older copy may still hold temporary chats; none is painted from disk, and an expired row never is.
            const now = Date.now();

            return {
                ...entry.data,
                collectedThreads: (entry.data.collectedThreads ?? []).filter((row) => typeof row.expiresAt !== "number" || row.expiresAt > now),
                temporaryThreads: [],
                threadCollections: entry.data.threadCollections ?? [],
                threads: entry.data.threads.filter((row) => typeof row.expiresAt !== "number" || row.expiresAt > now),
            };
        }

        storage.removeItem(cacheKey(userId));
    } catch {
        // Unreadable: the network path is the fallback.
    }

    return undefined;
};

/** Stores the projection of `data` for `userId`. Best effort: a full or unavailable store is ignored. */
export const writeThreadListCache = (userId: string | undefined, data: unknown, storage: Storage | undefined = getThreadListStorage()): void => {
    if (!userId || !storage || writeHold.signingOut || writeHold.blockedUsers.has(userId)) {
        return;
    }

    try {
        const projected = projectThreadList(data, userId);

        if (projected) {
            storage.setItem(cacheKey(userId), JSON.stringify({ data: projected, userId, v: CACHE_VERSION }));
        }
    } catch {
        // Quota or a disabled store: the list just is not cached.
    }
};

/** Removes every user's stored list. For sign-out and anonymous-account conversion. */
export const clearThreadListCache = (storage: Storage | undefined = getThreadListStorage()): void => {
    clears.count += 1;
    writeHold.signingOut = true;
    writeHold.subject = observed.user;
    writeHold.sawNoUser = observed.user === undefined;

    if (!storage) {
        return;
    }

    try {
        const keys: string[] = [];

        for (let index = 0; index < storage.length; index += 1) {
            const key = storage.key(index);

            if (key?.startsWith(CACHE_PREFIX)) {
                keys.push(key);
            }
        }

        for (const key of keys) {
            storage.removeItem(key);
        }
    } catch {
        // Nothing to clear when the store is unavailable.
    }
};

/** Drops one user's stored list, for an account that was removed from this browser without being the one signed in. */
export const clearThreadListCacheFor = (userId: string, storage: Storage | undefined = getThreadListStorage()): void => {
    clears.count += 1;
    writeHold.blockedUsers.add(userId);

    try {
        for (const key of [cacheKey(userId), ...olderCacheKeys(userId)]) {
            storage?.removeItem(key);
        }
    } catch {
        // Nothing to clear when the store is unavailable.
    }
};

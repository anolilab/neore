import { CLOSED_TAB_QUEUE_KEY_PREFIX as KEY_PREFIX, PROMPT_QUEUE_STORAGE_KEY_PREFIX, QUEUE_TAB_ID_KEY as TAB_ID_KEY } from "./prompt-queue-session";

/**
 * Queued messages of a tab that was closed. A tab keeps its queues in its own `sessionStorage` (`prompt-queue-store.ts`), which ends
 * with it, so it also keeps a copy here, in `localStorage`, under its own id. The copy is nobody else's while the tab lives: each tab
 * drains its own queue, and a shared one would be sent once per tab. The tab holds a Web Lock for as long as it is open; the browser
 * lets go of it when the tab closes, crashes or is discarded, and the next tab on that chat to get the lock takes the queue over.
 *
 * A reload lets go of the lock too, and so does a tab that is brought back later (discarded, or reopened): its `sessionStorage` still
 * holds the queue. So a tab that takes a queue over leaves a mark in the copy's place, and the tab that notes that copy as its own
 * (`noteCopy`) finds the mark when it comes back and drops its queue (`wasTakenOver`). A copy that is merely gone (the chat was locked, or
 * 30 days passed) says nothing: the tab keeps what it holds. A waiting tab gives a reload a moment first.
 *
 * One entry per account, chat and tab: `neore-queue:<userId>:<threadId>:<tabId>`, `{ q: the serialized queue, t: saved at }`. It goes
 * with the account's drafts on sign-out and account switch, when the chat is locked, and after 30 days. A browser without Web Locks keeps no copy: nothing could tell a
 * closed tab from an open one there.
 */

const LOCK_PREFIX = "neore-queue-tab:";
/** Which copy is this tab's own, by chat. Under the queues' own prefix, so it goes when they do. */
const OWN_COPY_PREFIX = `${PROMPT_QUEUE_STORAGE_KEY_PREFIX}copy:`;

/** How long a tab that let go of its lock may take to come back, as a reload does, before another takes its queues. */
export const RELOAD_GRACE_MS = 5000;

/** Another tab holds a lock it waited for only for an instant: a tab that finds its own id's lock held asks again before it takes a new id. */
const OWN_LOCK_RETRY_MS = 50;
const OWN_LOCK_TRIES = 4;
/** After a reload the former id is surely this tab's own (a duplicated tab is a new navigation), so it waits out a busy tab, about 3 seconds. */
const OWN_LOCK_TRIES_AFTER_RELOAD = 60;

/** As long as an unsent draft is kept. */
export const CLOSED_QUEUE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface Session {
    /** Ends every wait for another tab's lock, and this tab's own hold. */
    end: AbortController;
    locks: LockManager;
    /** Set once this tab holds the lock of its id: only then may it keep a copy. */
    tabId?: string;
    userId: string;
    /** The copies this tab waits for already. */
    waiting: Set<string>;
}

const state: { session?: Session } = {};

/** What to do with a queue that was taken over, by chat. */
const takers = new Map<string, (serialized: string) => void>();

const keysFrom = (prefix: string): string[] => {
    try {
        return Object.keys(globalThis.localStorage).filter((key) => key.startsWith(prefix));
    } catch {
        return [];
    }
};

const remove = (key: string): void => {
    try {
        globalThis.localStorage.removeItem(key);
    } catch {
        // Blocked storage holds nothing to remove.
    }
};

/** Left in the place of a copy that was taken over, for as long as the copy would have been kept. */
const takenMark = (): string => JSON.stringify({ t: Date.now(), taken: true });

const isTakenMark = (raw: string | null): boolean => {
    try {
        return (JSON.parse(raw ?? "null") as { taken?: unknown } | null)?.taken === true;
    } catch {
        return false;
    }
};

const threadPrefix = (userId: string, threadId: string): string => `${KEY_PREFIX}${userId}:${threadId}:`;

/** The serialized queue under `key`, none for one taken over; an expired or unreadable entry is removed. */
const read = (key: string, now = Date.now()): string | undefined => {
    try {
        const entry = JSON.parse(globalThis.localStorage.getItem(key) ?? "null") as { q?: unknown; t?: unknown; taken?: unknown } | null;

        if (typeof entry?.t === "number" && entry.t > now - CLOSED_QUEUE_TTL_MS && (typeof entry.q === "string" || entry.taken === true)) {
            return typeof entry.q === "string" ? entry.q : undefined;
        }
    } catch {
        // Not an entry of ours, or not whole.
    }

    remove(key);

    return undefined;
};

const ownTabId = (): string | undefined => {
    try {
        return globalThis.sessionStorage.getItem(TAB_ID_KEY) ?? undefined;
    } catch {
        return undefined;
    }
};

const pause = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** Resolves once the session has ended. */
const endOf = async (session: Session): Promise<void> => {
    await new Promise<void>((resolve) => {
        session.end.signal.addEventListener("abort", () => resolve(), { once: true });
    });
};

/** Takes the lock of `tabId` if it is free, and holds it until the session ends. Answers once it is known. */
const tryHold = async (tabId: string, session: Session): Promise<boolean> =>
    await new Promise<boolean>((resolve) => {
        session.locks
            .request(`${LOCK_PREFIX}${tabId}`, { ifAvailable: true }, async (lock) => {
                resolve(lock !== null);

                if (lock !== null) {
                    await endOf(session);
                }
            })
            .catch(() => resolve(false));
    });

/** Holds the lock of the id this tab had before, or answers false: a duplicated tab starts with a copy of the other's id, whose lock that tab holds. */
const holdFormerId = async (tabId: string, session: Session): Promise<boolean> => {
    const [navigation] = globalThis.performance?.getEntriesByType?.("navigation") ?? [];
    const tries = (navigation as PerformanceNavigationTiming | undefined)?.type === "reload" ? OWN_LOCK_TRIES_AFTER_RELOAD : OWN_LOCK_TRIES;

    for (let attempt = 0; attempt < tries; attempt += 1) {
        if (attempt > 0) {
            await pause(OWN_LOCK_RETRY_MS);
        }

        if (await tryHold(tabId, session)) {
            return true;
        }
    }

    return false;
};

/** Holds this tab's lock until the session ends, under its former id if that is still its own, else under a new one. Answers the id, once held. */
const holdTabLock = async (session: Session): Promise<string | undefined> => {
    const former = ownTabId();
    const tabId = former !== undefined && (await holdFormerId(former, session)) ? former : crypto.randomUUID();

    if ((tabId !== former && !(await tryHold(tabId, session))) || session.end.signal.aborted) {
        return undefined;
    }

    try {
        globalThis.sessionStorage.setItem(TAB_ID_KEY, tabId);
    } catch {
        // The id lives as long as this page: a reload then takes its copy over as another tab would.
    }

    return tabId;
};

const markTaken = (key: string): void => {
    try {
        globalThis.localStorage.setItem(key, takenMark());
    } catch {
        // Full: smaller than what it replaces, so this is blocked storage, which held nothing.
        remove(key);
    }
};

/** Hands the queue under `key` to the chat's taker. Called with the lock of its tab held: one waiter gets it, the next finds nothing. */
const takeCopy = (key: string, threadId: string, session: Session): void => {
    const taker = takers.get(threadId);

    // The chat is no longer open here: left for the tab that opens it next.
    if (session !== state.session || taker === undefined) {
        return;
    }

    const queue = read(key);

    if (queue !== undefined) {
        // Taken first, marked after: a crash in between shows the messages twice, never not at all.
        taker(queue);
        markTaken(key);
    }
};

/** Takes the queue under `key` once its tab is gone for good: now, if its lock is free, else when it has let go and not come back. */
const takeWhenClosed = async (key: string, threadId: string, session: Session): Promise<void> => {
    const lock = `${LOCK_PREFIX}${key.slice(key.lastIndexOf(":") + 1)}`;
    const { signal } = session.end;
    const isGone = async (): Promise<boolean> =>
        await session.locks.request(lock, { ifAvailable: true }, (held) => {
            if (held !== null) {
                takeCopy(key, threadId, session);
            }

            return held !== null;
        });

    while (!signal.aborted && !(await isGone())) {
        // Granted when the tab lets go, and given back at once: a tab that only reloads takes it again.
        await session.locks.request(lock, { signal }, () => undefined);
        await pause(RELOAD_GRACE_MS);
    }
};

/** Waits for the tab that keeps `key` to close, then takes its queue over. */
const waitFor = (key: string, threadId: string, session: Session): void => {
    if (session.waiting.has(key) || key.endsWith(`:${String(session.tabId)}`)) {
        return;
    }

    const wait = async (): Promise<void> => {
        try {
            await takeWhenClosed(key, threadId, session);
        } catch {
            // The session ended while it waited.
        }

        session.waiting.delete(key);
    };

    session.waiting.add(key);
    void wait();
};

/** Waits for each queue another tab keeps for this chat now. */
const waitForAll = (threadId: string, session: Session): void => {
    const kept = keysFrom(threadPrefix(session.userId, threadId));

    for (const key of kept) {
        waitFor(key, threadId, session);
    }
};

// A tab that starts a queue on a chat open here says so: this tab waits for it from then on, not only for the ones it found.
const onStorage = (event: StorageEvent): void => {
    const { session } = state;

    const isNew = event.newValue !== null && !isTakenMark(event.newValue) && (event.oldValue === null || isTakenMark(event.oldValue));

    if (session === undefined || event.key === null || !isNew) {
        return;
    }

    for (const threadId of takers.keys()) {
        if (event.key.startsWith(threadPrefix(session.userId, threadId))) {
            waitFor(event.key, threadId, session);
        }
    }
};

/**
 * The confirmed account. `onReady` runs once this tab may keep copies, for the queues it already holds. Called again with the same
 * account it does nothing.
 */
export const startClosedTabQueues = (userId: string, onReady: () => void): void => {
    const manager = typeof navigator === "undefined" ? undefined : navigator.locks;

    if (manager === undefined || state.session?.userId === userId) {
        return;
    }

    state.session?.end.abort();

    const session: Session = { end: new AbortController(), locks: manager, userId, waiting: new Set() };

    state.session = session;
    globalThis.addEventListener("storage", onStorage);

    // Read once, so what expired goes even for a chat that is never opened again.
    for (const key of keysFrom(`${KEY_PREFIX}${userId}:`)) {
        read(key);
    }

    const start = async (): Promise<void> => {
        const tabId = await holdTabLock(session);

        if (session === state.session) {
            state.session.tabId = tabId;
            onReady();

            for (const threadId of takers.keys()) {
                waitForAll(threadId, session);
            }
        }
    };

    void start();
};

/** Notes which copy holds this tab's queue for a chat (`undefined`: none does). */
export const noteCopy = (threadId: string, key: string | undefined): void => {
    try {
        if (key === undefined) {
            globalThis.sessionStorage.removeItem(OWN_COPY_PREFIX + threadId);
        } else {
            globalThis.sessionStorage.setItem(OWN_COPY_PREFIX + threadId, key);
        }
    } catch {
        // Blocked storage keeps no queue for this tab either.
    }
};

/** Whether another tab took this tab's queue for a chat while it was gone: the copy it noted as its own holds that tab's mark. */
export const wasTakenOver = (threadId: string): boolean => {
    try {
        const copy = globalThis.sessionStorage.getItem(OWN_COPY_PREFIX + threadId);

        return copy !== null && isTakenMark(globalThis.localStorage.getItem(copy));
    } catch {
        return false;
    }
};

/** Keeps this tab's queue for a chat, or forgets it (`undefined`: nothing left to send). Nothing is kept until the tab holds its lock. */
export const keepForNextTab = (threadId: string, serialized: string | undefined): void => {
    const { session } = state;

    if (session?.tabId === undefined) {
        return;
    }

    const key = `${threadPrefix(session.userId, threadId)}${session.tabId}`;

    if (serialized === undefined) {
        remove(key);
        noteCopy(threadId, undefined);

        return;
    }

    try {
        globalThis.localStorage.setItem(key, JSON.stringify({ q: serialized, t: Date.now() }));
        noteCopy(threadId, key);
    } catch {
        // Full or blocked: an older copy, with messages sent since, must not come back later.
        remove(key);
        noteCopy(threadId, undefined);
    }
};

/**
 * Takes over the queues that closed tabs left for this chat, now and whenever a tab with one closes, for as long as the chat is shown
 * here: messages taken for a chat nobody looks at would be lost to the tab that opens it next. Returns what ends it.
 */
export const takeClosedTabQueues = (threadId: string, taker: (serialized: string) => void): (() => void) => {
    takers.set(threadId, taker);

    if (state.session?.tabId !== undefined) {
        waitForAll(threadId, state.session);
    }

    return () => {
        if (takers.get(threadId) === taker) {
            takers.delete(threadId);
        }
    };
};

/** Removes the copies of one chat, for every account and tab: it was locked, and its queued messages are its content. */
export const dropClosedTabQueuesOf = (threadId: string): void => {
    for (const key of keysFrom(KEY_PREFIX)) {
        if (key.split(":", 3)[2] === threadId) {
            remove(key);
        }
    }
};

/** The session ended: this tab waits for no other and lets go of its lock. The copies themselves go with `clearPromptQueues`. */
export const endClosedTabQueues = (): void => {
    const { session } = state;

    state.session = undefined;
    session?.end.abort();
};

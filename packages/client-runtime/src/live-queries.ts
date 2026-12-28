/**
 * Live `crpc` queries: a WebSocket subscription per ACTIVE query, pushed into
 * the TanStack cache.
 *
 * `lunoraQueryOptions` — what every `crpc.x.y.queryOptions()` used to return —
 * fetches once with an infinite `staleTime` and opens no socket. The app was
 * written against a backend that pushed every change, so screens stayed stale
 * after a mutation until a reload (a created task never appeared on `/tasks`).
 * This restores push semantics without touching the call sites: a manager
 * listening to the query cache, subscribing while a key has observers.
 *
 * - A query SUBSCRIBES when it is a Lunora key (`["lunora", path, args,
 *   shardKey]`), has an enabled observer, and has not opted out with
 *   `meta.lunoraLive === false` — the ONE opt-out, which `crpc`'s
 *   `queryOptions` writes for `{ live: false }` and for `NEVER_LIVE` paths. `skipToken` queries never qualify: their
 *   queryFn is `skipToken`, so they are never active.
 * - It UNSUBSCRIBES `LINGER_MS` after its last observer leaves, and at once when
 *   the cache drops it. Keeping unobserved queries live until gc would keep them
 *   re-running on the one `__root__` Durable Object for five minutes after the
 *   screen that wanted them is gone. The cached value stays; the next observer
 *   resubscribes, and the server's seed push brings it current.
 * - `fetch` (the queryFn) answers from the subscription when one is open —
 *   otherwise the first paint of every live query would run it twice on the
 *   DO, once for the RPC and once for the subscription seed. With no
 *   subscription (SSR, route loaders, opted-out queries) it is a plain RPC.
 * - The socket authenticates with a single-use TICKET (`ws-ticket.ts`), minted
 *   with the RPC bearer right before every (re)connect — never the JWT itself,
 *   which would ride the upgrade URL into the Worker's request logs. It bounces
 *   when the bearer's subject changes. `setAuthToken` alone never reconnects a socket that
 *   opened anonymously, so without the bounce every subscription opened before
 *   the token landed would stay anonymous for the life of the page.
 */
import type { LunoraClient } from "@lunora/client";
import type { Query, QueryCacheNotifyEvent, QueryClient, QueryKey } from "@tanstack/react-query";

import { hydratedAuthTokenOf } from "./hydrate-auth-token";
import { Entry, NO_VALUE } from "./live-query-entry";
import { resetShardRegistry } from "./shard-routing";
import { THREAD_QUERY_PATHS } from "./thread-queries";
import { forgetAllUnlockProofs, onUnlockExpired } from "./unlock-proofs";
import type { WsTicketMinter } from "./ws-ticket";

export { FIRST_VALUE_TIMEOUT_MS } from "./live-query-entry";

/** The slice of `LunoraClient` this needs — the real signatures, narrowed so tests can fake it. */
export type LiveQueryClient = Pick<LunoraClient, "getAuthToken" | "onAuthTokenChange" | "onIdentityChange" | "query" | "setWsTicket" | "subscribe">;

type WsTicketProvider = Extract<Parameters<LunoraClient["setWsTicket"]>[0], (...args: never[]) => unknown>;

interface LunoraReference {
    __lunoraRef: string;
}

/** How long an unobserved query stays subscribed — covers a quick navigate-and-back. */
export const LINGER_MS = 10_000;

/**
 * How many subscriptions may be SEEDING (subscribed, first value not yet in) at
 * once. The server runs each seed on the one `__root__` Durable Object, and a
 * burst of them is the concurrency trigger for local dev's fatal
 * `Network connection lost.` — eleven seeds sent at once (the `/chat` first
 * paint) killed `wrangler dev` in 2 of 7 runs; three at a time, 0 of 4, and
 * finished as fast (~4s cold), because the DO serialises them anyway.
 */
export const MAX_CONCURRENT_SEEDS = 3;

/** A seed that never answers gives its slot back after this long. */
export const SEED_SLOT_TIMEOUT_MS = 10_000;

/** Opt-out marker: `meta: { lunoraLive: false }` keeps a query a one-shot fetch. */
export const LIVE_META_KEY = "lunoraLive";

/**
 * Where `crpc` puts a live query's call args. The key cannot carry them: since
 * `@lunora/react@alpha.166` its args slot is the wire-encoded STRING, and
 * subscribing with that sends the procedure a string instead of its args.
 */
export const LIVE_ARGS_META_KEY = "lunoraArgs";

/** `{ shardKey }` from a Lunora query key's shard slot (`["lunora", fn, args, shardKey | null]`), or `{}`. */
const shardOptionsOfKey = (queryKey: QueryKey): { shardKey?: string } => (typeof queryKey[3] === "string" ? { shardKey: queryKey[3] } : {});

/** Which shard a chat lives on is the account's own: another account must run its own lookup, not reuse (or join) the one before it. */
const SHARD_LOOKUP_REFS: ReadonlySet<string> = new Set(["chat_sharing:resolveThreadShard"]);

/**
 * The `__lunoraRef`s (a key's function slot) of reads that hold one account's own text and are removed outright when the
 * account changes: `chat.prompt_outline.getThreadPromptOutline` and `skills.learned_functions.listLearnedSkills`.
 */
const ACCOUNT_TEXT_REFS: ReadonlySet<string> = new Set(["chat_prompt_outline:getThreadPromptOutline", "skills_learned_functions:listLearnedSkills"]);

const isLunoraKey = (queryKey: QueryKey): queryKey is readonly ["lunora", string, unknown, string | null] =>
    queryKey[0] === "lunora" && typeof queryKey[1] === "string";

/**
 * The call args of a Lunora query: from `meta` (the query's, or — after a
 * hydrate drops it — an observer's), else decoded from the key's args slot,
 * which is the encoded string on current `@lunora/react` and the object before.
 */
const argsOf = (query: Query): Record<string, unknown> => {
    const fromMeta
        = query.options.meta?.[LIVE_ARGS_META_KEY]
            ?? query.observers.find((observer) => observer.options.meta?.[LIVE_ARGS_META_KEY])?.options.meta?.[LIVE_ARGS_META_KEY];

    if (fromMeta !== undefined) {
        return fromMeta as Record<string, unknown>;
    }

    const keyed = query.queryKey[2];

    return ((typeof keyed === "string" ? JSON.parse(keyed) : keyed) ?? {}) as Record<string, unknown>;
};

const optedOut = (query: Query): boolean => {
    if (query.options.meta?.[LIVE_META_KEY] === false) {
        return true;
    }

    // A dehydrated query can come back without its meta; the observers' options
    // are what the call site actually passed.
    return query.observers.some((observer) => observer.options.meta?.[LIVE_META_KEY] === false);
};

/**
 * Installs `token` under its own subject, which Lunora requires with every
 * bearer: it keys ordering and the offline queue, so a refresh for the same user
 * keeps queued writes and another user's token drops them. `null` signs out.
 * Returns the subject.
 */
export const installBearer = (client: Pick<LunoraClient, "setAuthToken">, token: string | null): string | null => {
    const subject = tokenSubject(token);

    client.setAuthToken(token, subject);

    return subject;
};

/**
 * The JWT subject, or the token itself when it is not a JWT. Only compared, never
 * trusted — the backend verifies the token on upgrade.
 */
export const tokenSubject = (token: string | null): string | null => {
    if (!token) {
        return null;
    }

    const payload = token.split(".", 3)[1];

    if (!payload) {
        return token;
    }

    try {
        const json = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))) as { sub?: unknown };

        return typeof json.sub === "string" ? json.sub : token;
    } catch {
        return token;
    }
};

export class LiveQueryManager {
    private readonly entries = new Map<string, Entry>();

    /** Server pushes per query hash — lets an in-flight RPC detect it lost a race. */
    private readonly pushes = new Map<string, number>();

    /** Entries waiting for a seed slot, in the order their queries asked. Thread reads go first (`THREAD_QUERY_PATHS`). */
    private readonly queue: string[] = [];

    /** How many entries at the head of `queue` are thread reads. */
    private queuedThreadReads = 0;

    private seeding = 0;

    private disconnectCache: (() => void) | undefined;

    private disconnectIdentity: (() => void) | undefined;

    private disconnectToken: (() => void) | undefined;

    private disconnectUnlock: (() => void) | undefined;

    public constructor(
        private readonly client: LiveQueryClient,
        private readonly queryClient: QueryClient,
        private readonly mintWsTicket: WsTicketMinter,
        /** Warn about a live query that is not live. The web app passes its build's dev flag; a `vite` build reads `import.meta.env.DEV`. */
        private readonly dev: boolean = false,
    ) {}

    /** Starts watching the cache and wires the socket's credential. Returns `disconnect`. */
    public connect(): () => void {
        this.disconnectCache = this.queryClient.getQueryCache().subscribe((event) => {
            this.onCacheEvent(event);
        });

        // A provider, so every (re)connect mints a fresh ticket for the CURRENT token.
        this.client.setWsTicket(this.wsTicketProvider());

        let subject = tokenSubject(this.client.getAuthToken());
        // Until the first identity change, the cache holds what the server rendered: the one change that keeps it is
        // the client adopting the very token the server rendered with (`seedHydratedAuthToken`).
        let firstChange = true;

        this.disconnectUnlock = onUnlockExpired((threadId, proof) => {
            this.dropThreadCache(threadId, proof);
        });

        this.disconnectToken = this.client.onAuthTokenChange((token) => {
            const next = tokenSubject(token);

            // A routine refresh of the same user's JWT keeps the socket: its
            // identity is still right, and a bounce re-seeds every subscription.
            if (next === subject) {
                return;
            }

            const adoptsHydratedToken = firstChange && subject === null && token !== null && token === hydratedAuthTokenOf(this.client);

            firstChange = false;
            subject = next;
            // Another user's grants are not this one's: shared objects re-resolve.
            resetShardRegistry();
            this.forgetReads(SHARD_LOOKUP_REFS);
            // Nor are another user's unlocked chats (`unlock-proofs.ts`).
            forgetAllUnlockProofs();
            // Nor the threads they read. Only a hydrating page's first token, the one the server rendered its threads
            // with, keeps them. Any other token from none may follow a cookie session of another account.
            // A NEW function identity is what makes `setWsTicket` close the open
            // sockets; the client resends every subscription on reconnect. First: the thread reads below subscribe
            // again at once, and on the previous account's socket a push could refill what they just emptied.
            this.client.setWsTicket(this.wsTicketProvider());
            // Nor another user's prompt outline or learned procedures, even for a hydrating page's first token. Blanked rather
            // than invalidated: an invalidated query keeps its old data while the new account's read runs or fails, and a
            // mounted list would go on showing the previous account's text. Removing it alone tells no observer.
            this.forgetReads(ACCOUNT_TEXT_REFS);

            if (!adoptsHydratedToken) {
                this.forgetThreadReads();
            }
        });

        // A cookie session's account change moves no token, so the subject above cannot see it; Lunora reports it here.
        // With a token the subject decides: without a user id, Lunora reads a token refresh as an identity change too.
        this.disconnectIdentity = this.client.onIdentityChange(() => {
            if (!(subject === null && this.client.getAuthToken() === null)) {
                return;
            }

            firstChange = false;
            // The open sockets were authenticated as the previous account: a new provider closes them, so the
            // subscriptions below go out on a socket under the current cookie, not the old one.
            this.client.setWsTicket(this.wsTicketProvider());
            this.forgetReads(ACCOUNT_TEXT_REFS);
            this.forgetThreadReads();
        });

        return () => {
            this.disconnect();
        };
    }

    public disconnect(): void {
        this.disconnectCache?.();
        this.disconnectIdentity?.();
        this.disconnectToken?.();
        this.disconnectUnlock?.();
        this.disconnectCache = undefined;
        this.disconnectIdentity = undefined;
        this.disconnectToken = undefined;
        this.disconnectUnlock = undefined;

        // `release` deletes from `entries`, so iterate a snapshot of the keys.
        const hashes = [...this.entries.keys()];

        for (const hash of hashes) {
            this.release(hash);
        }
    }

    /** Number of open subscriptions — for tests and the measurement script. */
    public get size(): number {
        return this.entries.size;
    }

    public isSubscribed(queryHash: string): boolean {
        return this.entries.has(queryHash);
    }

    /**
     * The live queryFn. Answers from an open subscription; otherwise RPC, guarded
     * against a push that lands while the RPC is in flight (the RPC's snapshot
     * would be OLDER than what the push already wrote to the cache).
     */
    public async fetch(queryKey: QueryKey, queryHash: string, reference: LunoraReference, args: Record<string, unknown>): Promise<unknown> {
        const entry = this.entries.get(queryHash);

        if (entry && entry.error === undefined) {
            if (entry.hasValue) {
                return entry.value;
            }

            const value = await entry.firstValue();

            if (value !== NO_VALUE) {
                return value;
            }
        }

        const pushesBefore = this.pushes.get(queryHash) ?? 0;
        const result = await this.client.query(reference as never, args as never, shardOptionsOfKey(queryKey));

        if ((this.pushes.get(queryHash) ?? 0) !== pushesBefore) {
            return this.queryClient.getQueryData(queryKey) ?? result;
        }

        return result;
    }

    /**
     * Resolved by the client at every (re)connect. No bearer means an anonymous
     * socket; a failed mint throws, and the client retries with backoff.
     */
    private wsTicketProvider(): WsTicketProvider {
        return async () => {
            const bearer = this.client.getAuthToken();

            return bearer ? await this.mintWsTicket(bearer) : undefined;
        };
    }

    /**
     * Drops the cached answers of one chat, which were read with its proof: the
     * Lunora reads that name the chat (`threadId` / `chatId`) and the ones that carry
     * the proof itself (a deck's `unlockProof` arg, which names no chat). Matched on the
     * decoded call args, never on the key text, and only for Lunora keys. Removing a
     * query fires `removed`, which releases its live subscription (`onCacheEvent`).
     */
    private dropThreadCache(threadId: string, proof: string): void {
        this.queryClient.removeQueries({
            predicate: (query) => {
                if (!isLunoraKey(query.queryKey)) {
                    return false;
                }

                const args = argsOf(query);

                return args.threadId === threadId || args.chatId === threadId || args.unlockProof === proof;
            },
        });
    }

    /**
     * Drops an account's thread reads (`THREAD_QUERY_PATHS`), which the long thread gcTime would keep after it
     * signed out. An unobserved read goes. An observed one loses its value and its subscription and subscribes
     * again: kept, the old account's thread would stay on screen until the new read lands, and for good if it fails.
     * It is emptied outright, not reset: a reset returns a query to its initial state, which `initialData` fills.
     */
    private forgetThreadReads(): void {
        this.forgetReads(THREAD_QUERY_PATHS);
    }

    /** Drops the reads of `paths`: an unobserved one from the cache, an observed one blanked and read again for the current account. */
    private forgetReads(paths: ReadonlySet<string>): void {
        const cache = this.queryClient.getQueryCache();
        const reads = cache.findAll({ predicate: (query) => isLunoraKey(query.queryKey) && paths.has(query.queryKey[1]) });

        for (const query of reads) {
            if (query.getObserversCount() === 0) {
                // `removed` releases its subscription (`onCacheEvent`).
                cache.remove(query);
            } else {
                this.release(query.queryHash);
                // The old account's read in flight must not land after the blank.
                void query.cancel({ silent: true });
                query.setState({
                    data: undefined,
                    dataUpdateCount: 0,
                    dataUpdatedAt: 0,
                    error: null,
                    errorUpdateCount: 0,
                    errorUpdatedAt: 0,
                    fetchFailureCount: 0,
                    fetchFailureReason: null,
                    fetchMeta: null,
                    fetchStatus: "idle",
                    isInvalidated: true,
                    status: "pending",
                });
                this.reconcile(query);
                // Errors land in the query's state; `refetchQueries` does not throw them.
                void this.queryClient.refetchQueries({ exact: true, queryKey: query.queryKey });
            }
        }
    }

    private onCacheEvent(event: QueryCacheNotifyEvent): void {
        const { query } = event;

        if (!isLunoraKey(query.queryKey)) {
            return;
        }

        switch (event.type) {
            case "observerAdded":
            case "observerOptionsUpdated":
            case "observerRemoved": {
                this.reconcile(query);

                return;
            }
            case "removed": {
                this.release(query.queryHash);

                break;
            }
            default:
        }
    }

    private reconcile(query: Query): void {
        const wanted = query.isActive() && !optedOut(query);
        const entry = this.entries.get(query.queryHash);

        if (wanted) {
            if (entry) {
                entry.stopLingering();
            } else {
                this.open(query);
            }

            return;
        }

        if (!entry || entry.isLingering) {
            return;
        }

        // Disabled or opted out while still observed: stop now. Unobserved: linger.
        if (query.getObserversCount() > 0) {
            this.release(query.queryHash);

            return;
        }

        entry.linger(LINGER_MS, () => {
            this.release(query.queryHash);
        });
    }

    private open(query: Query): void {
        const path = query.queryKey[1] as string;

        this.entries.set(query.queryHash, new Entry(path, argsOf(query), query.queryKey));

        // A thread switch waits on the thread and the list, not on the sidebar's or the settings' other reads.
        if (THREAD_QUERY_PATHS.has(path)) {
            this.queue.splice(this.queuedThreadReads, 0, query.queryHash);
            this.queuedThreadReads += 1;
        } else {
            this.queue.push(query.queryHash);
        }

        this.pump();
    }

    /** Starts queued subscriptions while seed slots are free. */
    private pump(): void {
        while (this.seeding < MAX_CONCURRENT_SEEDS && this.queue.length > 0) {
            this.queuedThreadReads = Math.max(0, this.queuedThreadReads - 1);
            // A released entry is gone from `entries`; `start` skips it.
            this.start(this.queue.shift() as string);
        }
    }

    /**
     * The one place a seed slot is given back — `Entry.settle` / `Entry.close`
     * report whether the entry held one (first answer, error, slot timeout, release).
     */
    private freeSlot(heldSlot: boolean): void {
        if (!heldSlot) {
            return;
        }

        this.seeding -= 1;
        this.pump();
    }

    private settle(entry: Entry): void {
        this.freeSlot(entry.settle());
    }

    private start(hash: string): void {
        const entry = this.entries.get(hash);

        if (!entry?.beginSeeding(SEED_SLOT_TIMEOUT_MS, () => this.settle(entry))) {
            return;
        }

        const { path } = entry;

        this.seeding += 1;

        try {
            const unsubscribe = this.client.subscribe(
                { __lunoraRef: path } as never,
                entry.args as never,
                (value) => {
                    // An identity bounce resets the client's copy to `undefined`
                    // until the reseed lands; that is not data.
                    if (value === undefined || this.entries.get(hash) !== entry) {
                        return;
                    }

                    entry.receive(value);
                    this.pushes.set(hash, (this.pushes.get(hash) ?? 0) + 1);
                    this.queryClient.setQueryData(entry.queryKey, value);
                    this.settle(entry);
                },
                {
                    // A shared thread's or page's key names its owner's shard;
                    // the client opens a socket to that shard for it.
                    ...shardOptionsOfKey(entry.queryKey),
                    onError: (error) => {
                        if (this.entries.get(hash) !== entry) {
                            return;
                        }

                        // The subscription failed (auth, a throwing query,
                        // TOO_MANY_SUBSCRIPTIONS). The query keeps working as a
                        // one-shot fetch: `fetch` falls back to RPC, which reports
                        // the error through TanStack's own retry and error state.
                        entry.fail(error);
                        this.settle(entry);

                        if (this.dev) {
                            console.warn(`[lunora] live query ${path} is not live: ${error.code ?? "ERROR"} ${error.message}`);
                        }
                    },
                },
            );

            entry.attach(unsubscribe);
        } catch (error) {
            this.release(hash);

            if (this.dev) {
                console.warn(`[lunora] could not subscribe to ${path}`, error);
            }
        }
    }

    private release(hash: string): void {
        const entry = this.entries.get(hash);

        if (!entry) {
            return;
        }

        this.entries.delete(hash);
        this.pushes.delete(hash);
        this.freeSlot(entry.close());
    }
}

const managers = new WeakMap<object, LiveQueryManager>();

/**
 * Installs the manager for a client/QueryClient pair. Browser only: on the server
 * a query fetches once and is dehydrated, and the browser subscribes on hydrate.
 */
export const connectLiveQueries = (
    client: LiveQueryClient,
    queryClient: QueryClient,
    mintWsTicket: WsTicketMinter,
    { dev = false }: { dev?: boolean } = {},
): () => void => {
    if (typeof window === "undefined" || managers.has(client)) {
        return () => {};
    }

    const manager = new LiveQueryManager(client, queryClient, mintWsTicket, dev);

    managers.set(client, manager);

    const disconnect = manager.connect();

    return () => {
        disconnect();
        managers.delete(client);
    };
};

export const getLiveQueryManager = (client: object): LiveQueryManager | undefined => managers.get(client);

import { lunoraQueryOptions } from "@lunora/react";
import { dehydrate, environmentManager, hashKey, hydrate, QueryClient, QueryObserver, skipToken } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { seedHydratedAuthToken } from "./hydrate-auth-token";
import type { LiveQueryClient } from "./live-queries";
import {
    FIRST_VALUE_TIMEOUT_MS,
    LINGER_MS,
    LIVE_ARGS_META_KEY,
    LIVE_META_KEY,
    LiveQueryManager,
    MAX_CONCURRENT_SEEDS,
    SEED_SLOT_TIMEOUT_MS,
    tokenSubject,
} from "./live-queries";
import { createQueryClient } from "./query-client";
import { currentUnlockProof, rememberUnlockProof } from "./unlock-proofs";

type OnData = (value: unknown) => void;
type OnError = (error: { code?: string; message: string }) => void;

interface FakeSubscription {
    args: unknown;
    onData: OnData;
    onError?: OnError;
    path: string;
    unsubscribe: ReturnType<typeof vi.fn>;
}

const createClient = () => {
    let token: string | null = null;
    const tokenListeners = new Set<(token: string | null) => void>();
    const identityListeners = new Set<() => void>();
    const subscriptions: FakeSubscription[] = [];

    return {
        /** Lunora's `onIdentityChange`: a sign-out or user switch it retired, a cookie session's included. */
        changeIdentity: () => {
            for (const listener of identityListeners) {
                listener();
            }
        },
        client: {
            getAuthToken: () => token,
            onAuthTokenChange: (listener: (token: string | null) => void) => {
                tokenListeners.add(listener);

                return () => tokenListeners.delete(listener);
            },
            onIdentityChange: (listener: () => void) => {
                identityListeners.add(listener);

                return () => identityListeners.delete(listener);
            },
            query: vi.fn(async (_reference: never, _args: never) => "rpc"),
            setAuthToken: (next: string | null) => {
                token = next;

                for (const listener of tokenListeners) {
                    listener(next);
                }
            },
            setWsTicket: vi.fn(),
            subscribe: vi.fn((reference: never, args: never, onData: OnData, options?: { onError?: OnError }) => {
                const subscription: FakeSubscription = {
                    args,
                    onData,
                    onError: options?.onError,
                    path: (reference as { __lunoraRef: string }).__lunoraRef,
                    unsubscribe: vi.fn(),
                };

                subscriptions.push(subscription);

                return subscription.unsubscribe;
            }),
        },
        setToken: (next: string | null) => {
            token = next;

            for (const listener of tokenListeners) {
                listener(next);
            }
        },
        subscriptions,
    };
};

const jwt = (sub: string, iat = 1): string => `h.${btoa(JSON.stringify({ iat, sub }))}.s`;

const key = (path: string, args: Record<string, unknown> = {}) => ["lunora", path, args, null] as const;

describe(LiveQueryManager, () => {
    let queryClient: QueryClient;
    let fake: ReturnType<typeof createClient>;
    let manager: LiveQueryManager;
    let mintWsTicket: ReturnType<typeof vi.fn<(bearer: string) => Promise<string | undefined>>>;

    beforeEach(() => {
        vi.useFakeTimers();
        queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
        fake = createClient();
        mintWsTicket = vi.fn(async (bearer: string) => `ticket-for-${tokenSubject(bearer) ?? ""}`);
        // The fake implements the slice structurally; `LunoraClient`'s generic
        // `query`/`subscribe` signatures are what the cast stands in for.
        manager = new LiveQueryManager(fake.client as unknown as LiveQueryClient, queryClient, mintWsTicket);
        manager.connect();
    });

    afterEach(() => {
        manager.disconnect();
        queryClient.clear();
        vi.useRealTimers();
    });

    const observe = (queryKey: ReturnType<typeof key>, extra: Record<string, unknown> = {}) => {
        const observer = new QueryObserver(queryClient, {
            queryFn: async ({ queryKey: k }) => await manager.fetch(k, hashKey(k), { __lunoraRef: queryKey[1] }, queryKey[2]),
            queryKey,
            ...extra,
        });

        return observer.subscribe(() => {});
    };

    it("subscribes when a query gains an observer and pushes into the cache", async () => {
        const unobserve = observe(key("tasks_functions:getTaskBoard", { a: 1 }));

        expect(fake.subscriptions).toHaveLength(1);
        expect(fake.subscriptions[0]).toMatchObject({ args: { a: 1 }, path: "tasks_functions:getTaskBoard" });

        fake.subscriptions[0]!.onData(["task"]);
        await vi.runAllTimersAsync();

        expect(queryClient.getQueryData(key("tasks_functions:getTaskBoard", { a: 1 }))).toStrictEqual(["task"]);

        fake.subscriptions[0]!.onData(["task", "new task"]);

        expect(queryClient.getQueryData(key("tasks_functions:getTaskBoard", { a: 1 }))).toStrictEqual(["task", "new task"]);

        unobserve();
    });

    it("subscribes with the call args, not the key's encoded args string", () => {
        // `@lunora/react` keys args as their wire-encoded string; `crpc` puts the
        // object in meta. Subscribing with the string lost every required arg.
        const encoded = ["lunora", "chat_functions:getThread", '{"threadId":"t1"}', null] as const;
        const observer = new QueryObserver(queryClient, {
            meta: { [LIVE_ARGS_META_KEY]: { threadId: "t1" } },
            queryFn: async () => "rpc",
            queryKey: encoded,
        });
        const unobserve = observer.subscribe(() => {});

        expect(fake.subscriptions[0]).toMatchObject({ args: { threadId: "t1" }, path: "chat_functions:getThread" });

        unobserve();
    });

    it("decodes a string args slot when no meta carries the args", () => {
        const unobserve = observe(["lunora", "x:y", '{"a":1}', null] as unknown as ReturnType<typeof key>);

        expect(fake.subscriptions[0]).toMatchObject({ args: { a: 1 } });

        unobserve();
    });

    it("answers the queryFn from the subscription instead of a second RPC", async () => {
        const unobserve = observe(key("x:y"));

        fake.subscriptions[0]!.onData("pushed");
        await vi.runAllTimersAsync();

        expect(fake.client.query).not.toHaveBeenCalled();
        expect(queryClient.getQueryData(key("x:y"))).toBe("pushed");

        unobserve();
    });

    it("falls back to RPC when the subscription errors", async () => {
        const unobserve = observe(key("x:y"));

        fake.subscriptions[0]!.onError!({ code: "TOO_MANY_SUBSCRIPTIONS", message: "cap" });
        await vi.runAllTimersAsync();

        expect(fake.client.query).toHaveBeenCalledTimes(1);
        expect(queryClient.getQueryData(key("x:y"))).toBe("rpc");

        unobserve();
    });

    it("falls back to RPC when no first value arrives in time", async () => {
        const unobserve = observe(key("x:y"));

        await vi.advanceTimersByTimeAsync(FIRST_VALUE_TIMEOUT_MS + 1);

        expect(fake.client.query).toHaveBeenCalledTimes(1);
        expect(queryClient.getQueryData(key("x:y"))).toBe("rpc");

        unobserve();
    });

    it("keeps a newer push over an RPC snapshot that resolves after it", async () => {
        // The RPC answers "older" on a timer the test advances only AFTER the push.
        const RPC_LATENCY_MS = 50;

        fake.client.query.mockImplementationOnce(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, RPC_LATENCY_MS);
            });

            return "older";
        });

        // No subscription for this key: an unobserved prefetch.
        const fetching = manager.fetch(key("x:y"), hashKey(key("x:y")), { __lunoraRef: "x:y" }, {});
        const unobserve = observe(key("x:y"));

        fake.subscriptions[0]!.onData("newer");
        await vi.advanceTimersByTimeAsync(RPC_LATENCY_MS);

        expect(await fetching).toBe("newer");

        unobserve();
    });

    it("unsubscribes after the linger once the last observer leaves", () => {
        const unobserve = observe(key("x:y"));

        unobserve();

        expect(fake.subscriptions[0]!.unsubscribe).not.toHaveBeenCalled();

        vi.advanceTimersByTime(LINGER_MS);

        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);
        expect(manager.size).toBe(0);
    });

    it("keeps the subscription when an observer returns within the linger", () => {
        observe(key("x:y"))();

        vi.advanceTimersByTime(LINGER_MS / 2);

        const unobserve = observe(key("x:y"));

        vi.advanceTimersByTime(LINGER_MS * 2);

        expect(fake.subscriptions).toHaveLength(1);
        expect(fake.subscriptions[0]!.unsubscribe).not.toHaveBeenCalled();

        unobserve();
    });

    it("unsubscribes at once when the cache drops the query (gc, clear)", () => {
        observe(key("x:y"));

        queryClient.clear();

        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);
        expect(manager.size).toBe(0);
    });

    it("does not subscribe an opted-out query", () => {
        const unobserve = observe(key("x:y"), { meta: { lunoraLive: false } });

        expect(fake.subscriptions).toHaveLength(0);

        unobserve();
    });

    it("does not subscribe a disabled or skipped query, and subscribes once it is enabled", () => {
        const skipped = observe(key("x:skipped"), { queryFn: skipToken });
        const observer = new QueryObserver(queryClient, { enabled: false, queryFn: async () => "rpc", queryKey: key("x:y") });
        const unobserve = observer.subscribe(() => {});

        expect(fake.subscriptions).toHaveLength(0);

        observer.setOptions({ enabled: true, queryFn: async () => "rpc", queryKey: key("x:y") });

        expect(fake.subscriptions).toHaveLength(1);

        observer.setOptions({ enabled: false, queryFn: async () => "rpc", queryKey: key("x:y") });

        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);

        skipped();
        unobserve();
    });

    it("ignores queries that are not Lunora keys", () => {
        const observer = new QueryObserver(queryClient, { queryFn: async () => 1, queryKey: ["something-else"] });
        const unobserve = observer.subscribe(() => {});

        expect(fake.subscriptions).toHaveLength(0);

        unobserve();
    });

    it("subscribes a query hydrated from SSR once it is observed, without refetching", async () => {
        const server = new QueryClient();

        await server.prefetchQuery({ queryFn: async () => "ssr", queryKey: key("x:y") });
        hydrate(queryClient, dehydrate(server));

        expect(fake.subscriptions).toHaveLength(0);

        const unobserve = observe(key("x:y"));

        expect(fake.subscriptions).toHaveLength(1);
        expect(queryClient.getQueryData(key("x:y"))).toBe("ssr");
        expect(fake.client.query).not.toHaveBeenCalled();

        fake.subscriptions[0]!.onData("live");

        expect(queryClient.getQueryData(key("x:y"))).toBe("live");

        unobserve();
    });

    it("hands the socket a provider that mints a ticket for the current token, never the token itself", async () => {
        const provider = fake.client.setWsTicket.mock.calls[0]![0] as () => Promise<string | undefined>;

        await expect(provider()).resolves.toBeUndefined();
        expect(mintWsTicket).not.toHaveBeenCalled();

        fake.setToken(jwt("user-1"));

        await expect(provider()).resolves.toBe("ticket-for-user-1");
        expect(mintWsTicket).toHaveBeenLastCalledWith(jwt("user-1"));
    });

    it("mints a fresh ticket on every (re)connect", async () => {
        fake.setToken(jwt("user-1"));

        const provider = fake.client.setWsTicket.mock.calls.at(-1)![0] as () => Promise<string | undefined>;

        await provider();
        await provider();

        expect(mintWsTicket).toHaveBeenCalledTimes(2);
    });

    it("lets a failed mint throw, so the client retries instead of opening anonymously", async () => {
        fake.setToken(jwt("user-1"));
        mintWsTicket.mockRejectedValueOnce(new Error("ws-ticket: 503"));

        const provider = fake.client.setWsTicket.mock.calls.at(-1)![0] as () => Promise<string | undefined>;

        await expect(provider()).rejects.toThrow("503");
    });

    it("reconnects the socket when the token's subject changes, not on a refresh", () => {
        expect(fake.client.setWsTicket).toHaveBeenCalledTimes(1);

        fake.setToken(jwt("user-1"));

        expect(fake.client.setWsTicket).toHaveBeenCalledTimes(2);

        fake.setToken(jwt("user-1", 2));

        expect(fake.client.setWsTicket).toHaveBeenCalledTimes(2);

        fake.setToken(jwt("user-2"));
        fake.setToken(null);

        expect(fake.client.setWsTicket).toHaveBeenCalledTimes(4);
    });

    it("drops the thread list when another account's token lands, not on the server-rendered first token or a refresh", () => {
        const threadList = key("chat_composite:getThreadListData");
        const other = key("tasks_functions:getTaskBoard");

        queryClient.setQueryData(threadList, ["rendered for user-1"]);
        queryClient.setQueryData(other, ["kept"]);

        vi.stubGlobal("window", globalThis);
        seedHydratedAuthToken(fake.client, jwt("user-1"));
        vi.unstubAllGlobals();
        fake.setToken(jwt("user-1", 2));

        expect(queryClient.getQueryData(threadList)).toStrictEqual(["rendered for user-1"]);

        fake.setToken(jwt("user-2"));

        expect(queryClient.getQueryData(threadList)).toBeUndefined();
        expect(queryClient.getQueryData(other)).toStrictEqual(["kept"]);

        // Across a token-less gap, the next account is still another one.
        queryClient.setQueryData(threadList, ["user-2's"]);
        fake.setToken(null);
        fake.setToken(jwt("user-3"));

        expect(queryClient.getQueryData(threadList)).toBeUndefined();

        // The same account back after a gap reads its list again: what was read without a bearer may be another
        // account's cookie session.
        fake.setToken(null);
        queryClient.setQueryData(threadList, ["read without a bearer"]);
        fake.setToken(jwt("user-3", 2));

        expect(queryClient.getQueryData(threadList)).toBeUndefined();
    });

    it("seeds at most MAX_CONCURRENT_SEEDS subscriptions at once", () => {
        const unobserve = Array.from({ length: MAX_CONCURRENT_SEEDS + 2 }, (_, index) => observe(key(`x:q${String(index)}`)));

        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS);
        expect(manager.size).toBe(MAX_CONCURRENT_SEEDS + 2);

        // A first value frees a slot…
        fake.subscriptions[0]!.onData("a");

        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS + 1);

        // …and so does an error.
        fake.subscriptions[1]!.onError!({ message: "boom" });

        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS + 2);

        for (const stop of unobserve) {
            stop();
        }
    });

    it("seeds thread reads before the queued others, in the order they asked", () => {
        const first = Array.from({ length: MAX_CONCURRENT_SEEDS }, (_, index) => observe(key(`x:q${String(index)}`)));
        const later = [
            observe(key("x:sidebar")),
            observe(key("chat_composite:getThreadListData")),
            observe(key("x:settings")),
            observe(key("chat_functions:getThread", { threadId: "t1" })),
        ];

        for (const subscription of fake.subscriptions.slice(0, MAX_CONCURRENT_SEEDS)) {
            subscription.onData("seeded");
        }

        fake.subscriptions.at(-1)!.onData("seeded");

        expect(fake.subscriptions.map((subscription) => subscription.path)).toStrictEqual([
            "x:q0",
            "x:q1",
            "x:q2",
            "chat_composite:getThreadListData",
            "chat_functions:getThread",
            "x:sidebar",
            "x:settings",
        ]);

        for (const stop of [...first, ...later]) {
            stop();
        }
    });

    it("closes a thread read's subscription after the linger while the app's client keeps its value for the thread gcTime", () => {
        environmentManager.setIsServer(() => false);
        const appClient = createQueryClient();

        environmentManager.setIsServer(() => typeof window === "undefined");
        const appManager = new LiveQueryManager(fake.client as unknown as LiveQueryClient, appClient, mintWsTicket);
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });

        appManager.connect();

        const unobserve = new QueryObserver(appClient, {
            queryFn: async ({ queryKey: k }) => await appManager.fetch(k, hashKey(k), { __lunoraRef: threadKey[1] }, threadKey[2]),
            queryKey: threadKey,
        }).subscribe(() => {});

        fake.subscriptions[0]!.onData({ title: "t1" });
        unobserve();
        vi.advanceTimersByTime(LINGER_MS);

        expect(appManager.size).toBe(0);
        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(10 * 60 * 1000);

        expect(appClient.getQueryData(threadKey)).toStrictEqual({ title: "t1" });

        appManager.disconnect();
        appClient.clear();
    });

    it("drops the previous user's unobserved thread reads when the token's subject changes", () => {
        fake.setToken(jwt("alice"));
        queryClient.setQueryData(key("chat_functions:getThread", { threadId: "old" }), { title: "alice's" });
        queryClient.setQueryData(key("tasks_functions:getTaskBoard"), ["kept"]);
        const unobserve = observe(key("chat_composite:getThreadListData"));

        fake.setToken(jwt("bob"));

        expect(queryClient.getQueryData(key("chat_functions:getThread", { threadId: "old" }))).toBeUndefined();
        expect(queryClient.getQueryData(key("tasks_functions:getTaskBoard"))).toStrictEqual(["kept"]);
        expect(queryClient.getQueryCache().find({ queryKey: key("chat_composite:getThreadListData") })).toBeDefined();

        unobserve();
    });

    it("blanks the previous user's prompt outline and learned procedures on a subject change, and a mounted list shows none of them", async () => {
        fake.setToken(jwt("alice"));
        const procedures = key("skills_learned_functions:listLearnedSkills", { status: "active" });
        const outline = key("chat_prompt_outline:getThreadPromptOutline", { threadId: "t1" });

        queryClient.setQueryData(outline, ["alice's prompt"]);
        queryClient.setQueryData(key("tasks_functions:getTaskBoard"), ["kept"]);

        // A mounted list read once, not live (`crpc`'s `live: false`): its observer holds alice's rows.
        let readFails = false;
        const observer = new QueryObserver(queryClient, {
            meta: { [LIVE_META_KEY]: false },
            queryFn: async () => {
                if (readFails) {
                    throw new Error("FORBIDDEN");
                }

                return [{ title: "alice's procedure" }];
            },
            queryKey: procedures,
            retry: false,
        });
        const results: unknown[] = [];
        const unobserve = observer.subscribe((result) => {
            results.push(result.data);
        });

        await vi.runAllTimersAsync();

        expect(observer.getCurrentResult().data).toStrictEqual([{ title: "alice's procedure" }]);

        // Bob's read fails: nothing of alice's may come back with it.
        readFails = true;
        fake.setToken(jwt("bob"));
        await vi.runAllTimersAsync();

        expect(observer.getCurrentResult().data).toBeUndefined();
        expect(observer.getCurrentResult().status).toBe("error");
        expect(results.at(-1)).toBeUndefined();
        expect(queryClient.getQueryData(outline)).toBeUndefined();
        expect(queryClient.getQueryData(key("tasks_functions:getTaskBoard"))).toStrictEqual(["kept"]);

        unobserve();
    });

    it("keeps the thread reads a page was rendered with when its first token arrives, and drops them on sign-out", async () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });
        const server = new QueryClient();

        // Hydrated from the server render, before any component observes it.
        await server.prefetchQuery({
            queryFn: async () => {
                return { title: "server-rendered" };
            },
            queryKey: threadKey,
        });
        hydrate(queryClient, dehydrate(server));
        vi.stubGlobal("window", globalThis);
        seedHydratedAuthToken(fake.client, jwt("alice"));
        vi.unstubAllGlobals();

        expect(queryClient.getQueryData(threadKey)).toStrictEqual({ title: "server-rendered" });

        fake.setToken(null);

        expect(queryClient.getQueryData(threadKey)).toBeUndefined();
    });

    it("drops a cookie session's thread reads when the page then adopts another account's token", () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });
        const listKey = key("chat_composite:getThreadListData");

        // A cookie session (no bearer) read alice's chats; one is on screen, one is not.
        queryClient.setQueryData(threadKey, { title: "alice's" });
        queryClient.setQueryData(listKey, ["alice's list"]);
        const unobserve = observe(listKey);

        fake.client.query.mockRejectedValue(new Error("FORBIDDEN"));
        fake.setToken(jwt("bob"));

        expect(queryClient.getQueryData(threadKey)).toBeUndefined();
        expect(queryClient.getQueryData(listKey)).toBeUndefined();

        unobserve();
    });

    it("keeps hydrated threads only for the token the page was rendered with, and only as its first", async () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });
        const server = new QueryClient();

        await server.prefetchQuery({
            queryFn: async () => {
                return { title: "alice's" };
            },
            queryKey: threadKey,
        });
        hydrate(queryClient, dehydrate(server));
        vi.stubGlobal("window", globalThis);
        // The server rendered for alice, but bob's token lands first: a different account.
        fake.setToken(jwt("bob"));
        fake.setToken(null);
        hydrate(queryClient, dehydrate(server));
        seedHydratedAuthToken(fake.client, jwt("alice"));
        vi.unstubAllGlobals();

        expect(queryClient.getQueryData(threadKey)).toBeUndefined();
    });

    it("blanks an observed thread read on an account switch and subscribes it again, so a failed read shows nothing of the old account", async () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });

        fake.setToken(jwt("alice"));
        const unobserve = observe(threadKey);

        fake.subscriptions[0]!.onData({ title: "alice's" });
        await vi.runAllTimersAsync();
        fake.client.query.mockRejectedValueOnce(new Error("FORBIDDEN"));

        // The sockets are swapped before the read subscribes again: no new subscription exists yet when they close.
        const subscriptionsAtSwap: number[] = [];

        fake.client.setWsTicket.mockImplementation(() => {
            subscriptionsAtSwap.push(fake.subscriptions.length);
        });
        fake.setToken(jwt("bob"));

        expect(subscriptionsAtSwap).toStrictEqual([1]);
        expect(queryClient.getQueryData(threadKey)).toBeUndefined();
        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledOnce();
        expect(fake.subscriptions).toHaveLength(2);

        fake.subscriptions[1]!.onError!({ code: "FORBIDDEN", message: "not bob's" });
        await vi.runAllTimersAsync();

        expect(queryClient.getQueryState(threadKey)).toMatchObject({ data: undefined, status: "error" });

        unobserve();
    });

    it("blanks an observed thread read seeded with the loader's initialData, which a reset would bring back", async () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });

        fake.setToken(jwt("alice"));
        // `chat-context.tsx` hands `getThread` the route loader's row as `initialData`: the query's initial state.
        const unobserve = observe(threadKey, { initialData: { title: "alice's" } });

        fake.client.query.mockRejectedValue(new Error("FORBIDDEN"));
        fake.setToken(jwt("bob"));

        expect(queryClient.getQueryData(threadKey)).toBeUndefined();

        fake.subscriptions.at(-1)!.onError!({ code: "FORBIDDEN", message: "not bob's" });
        await vi.runAllTimersAsync();

        expect(queryClient.getQueryState(threadKey)).toMatchObject({ data: undefined, status: "error" });

        unobserve();
    });

    it("blanks an observed thread read hydrated from the server on an account switch, and a failed read never brings it back", async () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });
        const server = new QueryClient();

        await server.prefetchQuery({
            queryFn: async () => {
                return { title: "alice's" };
            },
            queryKey: threadKey,
        });
        hydrate(queryClient, dehydrate(server));
        vi.stubGlobal("window", globalThis);
        seedHydratedAuthToken(fake.client, jwt("alice"));
        vi.unstubAllGlobals();
        const unobserve = observe(threadKey);

        fake.client.query.mockRejectedValue(new Error("FORBIDDEN"));
        fake.setToken(jwt("bob"));

        expect(queryClient.getQueryData(threadKey)).toBeUndefined();

        fake.subscriptions.at(-1)!.onError!({ code: "FORBIDDEN", message: "not bob's" });
        await vi.runAllTimersAsync();

        expect(queryClient.getQueryState(threadKey)).toMatchObject({ data: undefined, status: "error" });

        unobserve();
    });

    it("drops the thread reads when a cookie session's account changes, which moves no token, and not on a bearer's", () => {
        const threadKey = key("chat_functions:getThread", { threadId: "t1" });

        queryClient.setQueryData(threadKey, { title: "cookie user's" });
        const reconnects = fake.client.setWsTicket.mock.calls.length;

        fake.changeIdentity();

        expect(queryClient.getQueryData(threadKey)).toBeUndefined();
        // The sockets reconnect under the current cookie before the reads subscribe again.
        expect(fake.client.setWsTicket).toHaveBeenCalledTimes(reconnects + 1);

        // With a token the subject decides: Lunora reports a refresh without a user id as an identity change too.
        fake.setToken(jwt("alice"));
        queryClient.setQueryData(threadKey, { title: "alice's" });
        fake.changeIdentity();

        expect(queryClient.getQueryData(threadKey)).toStrictEqual({ title: "alice's" });
    });

    it("blanks a mounted learned-procedure list when a cookie session's account changes, and a failed read shows none of it", async () => {
        const procedures = key("skills_learned_functions:listLearnedSkills", { status: "active" });
        let readFails = false;
        const observer = new QueryObserver(queryClient, {
            meta: { [LIVE_META_KEY]: false },
            queryFn: async () => {
                if (readFails) {
                    throw new Error("FORBIDDEN");
                }

                return [{ title: "cookie user's procedure" }];
            },
            queryKey: procedures,
            retry: false,
        });
        const unobserve = observer.subscribe(() => {});

        await vi.runAllTimersAsync();

        expect(observer.getCurrentResult().data).toStrictEqual([{ title: "cookie user's procedure" }]);

        readFails = true;
        fake.changeIdentity();
        await vi.runAllTimersAsync();

        expect(observer.getCurrentResult().data).toBeUndefined();
        expect(observer.getCurrentResult().status).toBe("error");

        unobserve();
    });

    it("gives a slot back when a seed never answers, and skips queued entries that were released", () => {
        const first = Array.from({ length: MAX_CONCURRENT_SEEDS }, (_, index) => observe(key(`x:q${String(index)}`)));
        const queued = observe(key("x:queued"));
        const waiting = observe(key("x:waiting"));

        queryClient.removeQueries({ queryKey: key("x:queued") });
        vi.advanceTimersByTime(SEED_SLOT_TIMEOUT_MS);

        expect(fake.subscriptions.map((subscription) => subscription.path)).toStrictEqual(["x:q0", "x:q1", "x:q2", "x:waiting"]);

        for (const stop of [...first, queued, waiting]) {
            stop();
        }
    });

    it("gives a seeding slot back exactly once when released, and the queue moves on", () => {
        const unobserve = Array.from({ length: MAX_CONCURRENT_SEEDS + 1 }, (_, index) => observe(key(`x:q${String(index)}`)));

        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS);

        // Release a SEEDING entry (still waiting for its first value)…
        queryClient.removeQueries({ queryKey: key("x:q0") });

        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);
        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS + 1);

        // …its slot timeout must not free a second slot later.
        vi.advanceTimersByTime(SEED_SLOT_TIMEOUT_MS);
        const late = observe(key("x:late"));

        // The two surviving seeds timed out; the queued one and the late one fit.
        expect(fake.subscriptions.map((subscription) => subscription.path)).toStrictEqual(["x:q0", "x:q1", "x:q2", "x:q3", "x:late"]);

        for (const stop of [...unobserve, late]) {
            stop();
        }
    });

    it("does not free a slot when a settled entry is released", () => {
        const unobserve = Array.from({ length: MAX_CONCURRENT_SEEDS + 2 }, (_, index) => observe(key(`x:q${String(index)}`)));

        fake.subscriptions[0]!.onData("a");

        // q0 settled and freed its slot, which q3 took.
        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS + 1);

        queryClient.removeQueries({ queryKey: key("x:q0") });

        // Releasing the settled q0 frees nothing: q4 still waits.
        expect(fake.subscriptions).toHaveLength(MAX_CONCURRENT_SEEDS + 1);

        for (const stop of unobserve) {
            stop();
        }
    });

    it("tears down a subscription whose entry was released before subscribe returned", () => {
        fake.client.subscribe.mockImplementationOnce((reference: never, args: never, onData: OnData, options?: { onError?: OnError }) => {
            const subscription: FakeSubscription = {
                args,
                onData,
                onError: options?.onError,
                path: (reference as { __lunoraRef: string }).__lunoraRef,
                unsubscribe: vi.fn(),
            };

            fake.subscriptions.push(subscription);
            // The cache drops the query while the client is still subscribing.
            queryClient.removeQueries({ queryKey: key("x:y") });

            return subscription.unsubscribe;
        });

        const unobserve = observe(key("x:y"));

        // Torn down by `attach`, since `close` ran before there was anything to close.
        expect(fake.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);

        unobserve();
    });

    it("ignores the undefined an identity bounce resets the client's value to", () => {
        const unobserve = observe(key("x:y"));

        fake.subscriptions[0]!.onData("value");
        fake.subscriptions[0]!.onData(undefined);

        expect(queryClient.getQueryData(key("x:y"))).toBe("value");

        unobserve();
    });

    it("drops a chat's cached reads when its proof expires, and keeps other chats", () => {
        const locked = key("chat:getThreadWithData", { threadId: "locked-chat" });
        const other = key("chat:getThreadWithData", { threadId: "other-chat" });
        const unobserve = observe(locked);
        const unobserveOther = observe(other);

        queryClient.setQueryData(locked, { messages: ["secret"] });
        queryClient.setQueryData(other, { messages: ["public"] });
        rememberUnlockProof("locked-chat", "proof", Date.now() + 1000);

        vi.advanceTimersByTime(1000);

        expect(queryClient.getQueryData(locked)).toBeUndefined();
        expect(manager.isSubscribed(hashKey(locked))).toBe(false);
        expect(queryClient.getQueryData(other)).toEqual({ messages: ["public"] });

        unobserve();
        unobserveOther();
    });

    it("drops a read that names only the proof, a deck's, when its chat relocks", () => {
        const deck = key("chat_slides:getPresentation", { presentationId: "deck-1", unlockProof: "deck-proof" });
        const unobserve = observe(deck);

        queryClient.setQueryData(deck, { slides: ["secret"] });
        rememberUnlockProof("deck-chat", "deck-proof", Date.now() + 1000);

        vi.advanceTimersByTime(1000);

        expect(queryClient.getQueryData(deck)).toBeUndefined();
        expect(manager.isSubscribed(hashKey(deck))).toBe(false);

        unobserve();
    });

    it("keeps a non-Lunora query that only mentions the chat's id in its key", () => {
        const mentions = ["unrelated-cache", "locked-chat", { note: "locked-chat" }] as const;
        // Not a Lunora key, but its third element has the args shape a Lunora read has.
        const lookalike = ["other-cache", "chat:getThreadWithData", { threadId: "locked-chat" }] as const;
        const lunora = key("chat:getThreadWithData", { threadId: "locked-chat" });

        queryClient.setQueryData(mentions, { keep: true });
        queryClient.setQueryData(lookalike, { keep: true });
        queryClient.setQueryData(lunora, { messages: ["secret"] });
        rememberUnlockProof("locked-chat", "proof", Date.now() + 1000);

        vi.advanceTimersByTime(1000);

        expect(queryClient.getQueryData(mentions)).toEqual({ keep: true });
        expect(queryClient.getQueryData(lookalike)).toEqual({ keep: true });
        expect(queryClient.getQueryData(lunora)).toBeUndefined();
    });

    it("relocks a proof a render found lapsed before its timer fired, and drops the cache", async () => {
        const locked = key("chat:getThreadWithData", { threadId: "render-chat" });
        const unobserve = observe(locked);

        queryClient.setQueryData(locked, { messages: ["secret"] });
        rememberUnlockProof("render-chat", "proof", Date.now() + 1000);

        // The clock passes the expiry but the timer has not run (a throttled background tab).
        vi.setSystemTime(Date.now() + 5000);

        expect(currentUnlockProof("render-chat")).toBeUndefined();

        await Promise.resolve();

        expect(queryClient.getQueryData(locked)).toBeUndefined();

        unobserve();
    });

    it("keys a real chat query by the chat id it names, so the relock finds it", () => {
        const real = lunoraQueryOptions(
            {} as never,
            { __lunoraRef: "chat_functions:getThreadWithData" } as never,
            {
                threadId: "locked-chat",
            } as never,
        ).queryKey;

        expect(JSON.stringify(real)).toContain("locked-chat");
    });
});

describe(tokenSubject, () => {
    it("reads the JWT subject", () => {
        expect(tokenSubject(jwt("abc"))).toBe("abc");
    });

    it("falls back to the token for a non-JWT and null for none", () => {
        expect(tokenSubject("opaque")).toBe("opaque");
        expect(tokenSubject(null)).toBeNull();
    });
});

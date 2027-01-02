import { createInMemoryPersistence, createInMemoryQueryCache, LunoraClient } from "@lunora/client";
import { hashKey, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LiveQueryClient } from "./live-queries";
import { LiveQueryManager } from "./live-queries";
import { createWakeCheck, MIN_WAKE_GAP_MS } from "./wake-check";

type Listener = (event?: unknown) => void;

/** A socket that the test decides the fate of. `WebSocketImpl` of the real client, so its own reconnect code runs. */
class FakeSocket {
    public static readonly all: FakeSocket[] = [];

    private readonly listeners = new Map<string, Listener[]>();

    public constructor(public readonly url: string) {
        FakeSocket.all.push(this);
    }

    public addEventListener(type: string, listener: Listener): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    public close(): void {}

    public send(): void {}

    public emit(type: string, event: unknown = {}): void {
        const listeners = this.listeners.get(type) ?? [];

        for (const listener of listeners) {
            listener(event);
        }
    }
}

const FIRST_DELAY_MS = 1000;
/** The client's `wakeProbeTimeoutMs` default: how long a socket that looks open has to answer the ping. */
const PROBE_MS = 5000;
/** After two failed attempts the next one waits this long. */
const GROWN_DELAY_MS = 4000;

describe("the live client's wake-up", () => {
    const clients: LunoraClient[] = [];

    const liveClient = (): LunoraClient => {
        const client = new LunoraClient({
            persistence: createInMemoryPersistence(),
            queryCache: createInMemoryQueryCache(),
            reconnect: { initialDelayMs: FIRST_DELAY_MS, jitter: false, maxDelayMs: 30_000 },
            url: "http://localhost:1",
            WebSocket: FakeSocket as unknown as typeof WebSocket,
        });

        clients.push(client);

        return client;
    };

    /** A client whose first two sockets failed to open, so it waits out a reconnect delay that has grown. */
    const waitingClient = (): LunoraClient => {
        const client = liveClient();

        client.subscribe({ __lunoraRef: "chat:list" } as never, {} as never, () => {});
        FakeSocket.all.at(-1)?.emit("close", { code: 1006 });
        vi.advanceTimersByTime(FIRST_DELAY_MS);
        FakeSocket.all.at(-1)?.emit("close", { code: 1006 });
        vi.advanceTimersByTime(2 * FIRST_DELAY_MS);
        FakeSocket.all.at(-1)?.emit("close", { code: 1006 });

        return client;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        FakeSocket.all.length = 0;
    });

    afterEach(() => {
        for (const client of clients) {
            client.close();
        }

        clients.length = 0;
        vi.useRealTimers();
    });

    it("opens a socket that is waiting out its reconnect delay at once", () => {
        const client = waitingClient();

        expect(FakeSocket.all).toHaveLength(3);

        vi.advanceTimersByTime(GROWN_DELAY_MS - 1);
        expect(FakeSocket.all).toHaveLength(3);

        client.wake();
        expect(FakeSocket.all).toHaveLength(4);
    });

    describe("a socket that looks open", () => {
        const openClient = (): FakeSocket => {
            const client = liveClient();

            client.subscribe({ __lunoraRef: "chat:list" } as never, {} as never, () => {});

            const socket = FakeSocket.all.at(-1);

            socket?.emit("open");
            client.wake();

            return socket as FakeSocket;
        };

        it("is replaced when it stays silent for the probe time after the wake", () => {
            openClient();

            vi.advanceTimersByTime(PROBE_MS - 1);
            expect(FakeSocket.all).toHaveLength(1);

            vi.advanceTimersByTime(1);
            expect(FakeSocket.all).toHaveLength(2);
        });

        it("is kept when a frame comes back within the probe time", () => {
            const socket = openClient();

            vi.advanceTimersByTime(PROBE_MS - 1);
            socket.emit("message", { data: "{}" });
            vi.advanceTimersByTime(PROBE_MS);

            expect(FakeSocket.all).toHaveLength(1);
        });
    });

    describe(createWakeCheck, () => {
        const setup = (options: { isOnline?: boolean } = {}) => {
            const client = waitingClient();
            const queryClient = new QueryClient();
            const refetch = vi.spyOn(queryClient, "refetchQueries").mockResolvedValue();
            const check = createWakeCheck({ client, isOnline: () => options.isOnline ?? true, queryClient });

            return { check, client, refetch };
        };

        it("asks the client to check its connections and reads the open screen's stale queries once, without cutting one already running", () => {
            const { check, client, refetch } = setup();
            const wake = vi.spyOn(client, "wake");

            check();

            expect(wake).toHaveBeenCalledOnce();
            expect(FakeSocket.all).toHaveLength(4);
            expect(refetch).toHaveBeenCalledExactlyOnceWith({ predicate: expect.any(Function), stale: true, type: "active" }, { cancelRefetch: false });
        });

        it("reads a screen's query with no subscription again, and leaves a subscribed one to the reseed", async () => {
            const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
            const pushes: ((value: unknown) => void)[] = [];
            const subscriptionClient = {
                getAuthToken: () => null,
                onAuthTokenChange: () => () => {},
                onIdentityChange: () => () => {},
                query: vi.fn(async () => "rpc"),
                setWsTicket: () => {},
                subscribe: vi.fn((_reference: unknown, _args: unknown, onData: (value: unknown) => void) => {
                    pushes.push(onData);

                    return () => {};
                }),
            };
            const manager = new LiveQueryManager(subscriptionClient as unknown as LiveQueryClient, queryClient, async () => undefined);

            manager.connect();

            const liveKey = ["lunora", "chat:list", {}, null] as const;
            const liveRead = vi.fn(async () => await manager.fetch(liveKey, hashKey(liveKey), { __lunoraRef: "chat:list" }, {}));
            const plainRead = vi.fn(async () => "plain");
            const stops = [
                new QueryObserver(queryClient, { queryFn: liveRead, queryKey: liveKey }).subscribe(() => {}),
                new QueryObserver(queryClient, { queryFn: plainRead, queryKey: ["plain"] }).subscribe(() => {}),
            ];

            pushes[0]?.(["first push"]);
            await vi.advanceTimersByTimeAsync(0);
            expect([liveRead.mock.calls.length, plainRead.mock.calls.length]).toStrictEqual([1, 1]);

            createWakeCheck({
                client: { wake: vi.fn() } as unknown as LunoraClient,
                isOnline: () => true,
                isSubscribed: (hash) => manager.isSubscribed(hash),
                queryClient,
            })();
            await vi.advanceTimersByTimeAsync(0);

            expect([liveRead.mock.calls.length, plainRead.mock.calls.length]).toStrictEqual([1, 2]);

            for (const stop of stops) {
                stop();
            }

            manager.disconnect();
        });

        it("treats a wake that repeats within the minimum gap as the same wake, and a later one as a new wake", () => {
            const { check, client, refetch } = setup();
            const wake = vi.spyOn(client, "wake");

            check();
            vi.advanceTimersByTime(MIN_WAKE_GAP_MS - 1);
            check();
            expect(refetch).toHaveBeenCalledTimes(1);
            expect(wake).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(1);
            check();
            expect(refetch).toHaveBeenCalledTimes(2);
            expect(wake).toHaveBeenCalledTimes(2);
        });

        it("still reopens the socket while offline, leaves the reads to the reconnect's own, and leaves a backoff that is not long behind", () => {
            const { check, refetch } = setup({ isOnline: false });

            check();
            expect(FakeSocket.all).toHaveLength(4);
            expect(refetch).not.toHaveBeenCalled();

            // The attempt fails too (no network yet): the next one waits the first delay again, not the grown one.
            FakeSocket.all.at(-1)?.emit("close", { code: 1006 });
            vi.advanceTimersByTime(FIRST_DELAY_MS);
            expect(FakeSocket.all).toHaveLength(5);
        });
    });
});

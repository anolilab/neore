import { connect, launch } from "@cloudflare/playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import app from "./index";
import { signIn } from "./login";
import { INTERCEPTION_MS } from "./request-guard";
import { SessionLock } from "./session-lock";

/** The fake binding's RPCs, which the real launcher calls: `launch` to start a browser, `connectSession` to reconnect. */
interface FakeBinding {
    connectSession: (sessionId: string) => Promise<unknown>;
    launch: (options: unknown) => Promise<unknown>;
    sessions?: () => Promise<{ sessionId: string }[]>;
}

// eslint-disable-next-line no-restricted-syntax -- @cloudflare/playwright imports `cloudflare:workers`, which Node cannot load; the Worker takes the launcher from it, not from Env
vi.mock("@cloudflare/playwright", () => {
    return {
        connect: vi.fn(async (endpoint: FakeBinding, sessionId: string) => await endpoint.connectSession(sessionId)),
        launch: vi.fn(async (endpoint: FakeBinding, options: unknown) => await endpoint.launch(options)),
        sessions: vi.fn(async (endpoint: FakeBinding) => {
            const listed = await endpoint.sessions?.();

            return listed ?? [];
        }),
    };
});

// eslint-disable-next-line no-restricted-syntax -- a sign-in that ends right at its deadline cannot be timed through a page; the real `signIn` runs unless a test says otherwise
vi.mock("./login", async (importOriginal) => {
    const original = await importOriginal<typeof import("./login")>();

    return { ...original, signIn: vi.fn(original.signIn) };
});

/**
 * The `SESSION_LOCK` namespace: one `SessionLock` per session id, on storage kept in memory, which every app instance
 * given it shares, as every isolate shares the Durable Objects. `reachable` false has its calls never answer.
 */
const lockNamespace = () => {
    const locks = new Map<string, SessionLock>();
    const control = { reachable: true };
    const storageOf = () => {
        const stored = new Map<string, unknown>();

        return {
            delete: async (key: string) => stored.delete(key),
            get: async (key: string) => stored.get(key),
            put: async (key: string, value: unknown) => {
                stored.set(key, value);
            },
            setAlarm: async () => undefined,
        };
    };
    const namespace = {
        get: (id: string) => {
            return {
                fetch: async (url: string, init: RequestInit) => {
                    if (!control.reachable) {
                        return new Promise<Response>(() => {
                            // Never answers.
                        });
                    }

                    let lock = locks.get(id);

                    if (!lock) {
                        lock = new SessionLock({ storage: storageOf() } as never);
                        locks.set(id, lock);
                    }

                    return lock.fetch(new Request(url, init));
                },
            };
        },
        idFromName: (name: string) => name,
    };

    return { control, namespace };
};

/** A browser binding whose `connectSession` and `launch` answer only when the test says so; `started` says which ran. */
const binding = (lock = lockNamespace()) => {
    const pending: ((browser: unknown) => void)[] = [];
    const started: string[] = [];
    const start = (how: string) => async () =>
        new Promise((resolve) => {
            started.push(how);
            pending.push(resolve);
        });

    return {
        env: { BROWSER: { connectSession: start("connect"), launch: start("launch") }, NODE_ENV: "test", SESSION_LOCK: lock.namespace },
        lock,
        pending,
        started,
    };
};

/** A browser whose page cannot be set up: it has no page, and opening one fails. */
const brokenBrowser = (close: () => Promise<void>, sessionId: string) => {
    return {
        close,
        contexts: () => [],
        newPage: async () => {
            throw new Error("no page");
        },
        sessionId: () => sessionId,
    };
};

/** A browser whose page never sets up its lock: the sign-in on it runs until its budget ends. */
const stallingBrowser = (close: () => Promise<void>, sessionId: string) => {
    const context = {
        route: async () => undefined,
        routeWebSocket: async () =>
            new Promise<void>(() => {
                // Never settles.
            }),
    };
    const page = { close: async () => undefined, context: () => context, setDefaultTimeout: () => undefined, url: () => "about:blank" };

    // Reconnected: `close` stands for the browser's own `Browser.close`, which ends the session; `close()` only disconnects.
    return {
        close: async () => undefined,
        contexts: () => [{ pages: () => [page] }],
        newBrowserCDPSession: async () => {
            return { send: close };
        },
        sessionId: () => sessionId,
    };
};

interface Body {
    action?: string;
    budgetMs?: number;
    fullPage?: boolean;
    maxBytes?: number;
    origin?: string;
    password?: string;
    reconnectOnly?: boolean;
    selector?: string;
    sessionId?: string;
    sites?: { allow?: string[]; block?: string[] };
    url?: string;
    username?: string;
}

/** `body` posted to `path` of the Worker, or of `worker`: another instance of it. */
const post = async (env: ReturnType<typeof binding>["env"], path: string, body: Body, worker: typeof app = app) =>
    worker.request(path, { body: JSON.stringify(body), headers: { "content-type": "application/json" }, method: "POST" }, env);

const SAVED_SECRET = "s3cret-pw";

const LOGIN = { origin: "https://example.com", password: SAVED_SECRET, url: "https://example.com/login", username: "ann" };

describe("POST /login", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("refuses a budget too short for a sign-in, saying so", async () => {
        const response = await post(binding().env, "/login", { ...LOGIN, budgetMs: 5000 });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ error: expect.stringContaining("a sign-in needs at least 20 s"), success: false });
    });

    it("refuses a password too short to keep out of the results, before any browser opens", async () => {
        const { env, pending } = binding();
        const response = await post(env, "/login", { ...LOGIN, password: "abc" });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ error: expect.stringContaining("shorter than 4 characters is not filled"), success: false });
        expect(pending).toHaveLength(0);
    });

    it("ends within its budget when the browser does not start, and closes the browser that starts late", async () => {
        const { env, pending } = binding();
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000 });

        await vi.advanceTimersByTimeAsync(18_000);

        const answer = await response;

        expect(answer.status).toBe(504);

        const close = vi.fn(async () => undefined);

        pending[0]?.({ close, sessionId: () => "late" });
        await vi.advanceTimersByTimeAsync(0);

        expect(close).toHaveBeenCalledOnce();
    });

    it("says the caller's session is closed when its reconnect failed and the new browser does not start in time", async () => {
        const env = {
            BROWSER: {
                connectSession: async () => {
                    throw new Error("session gone");
                },
                launch: async () => await new Promise(() => {}),
            },
            NODE_ENV: "test",
            SESSION_LOCK: lockNamespace().namespace,
        };
        const response = post(env as never, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "gone" });

        await vi.advanceTimersByTimeAsync(18_000);

        const answer = await response;

        expect(answer.status).toBe(504);
        await expect(answer.json()).resolves.toMatchObject({ sessionClosed: true });
    });

    it("says the caller's session is closed when its reconnect failed and launching a new browser fails", async () => {
        const env = {
            BROWSER: {
                connectSession: async () => {
                    throw new Error("session gone");
                },
                launch: async () => {
                    throw new Error("no browsers left");
                },
            },
            NODE_ENV: "test",
            SESSION_LOCK: lockNamespace().namespace,
        };
        const answer = await post(env as never, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "gone" });

        expect(answer.status).toBe(500);
        await expect(answer.json()).resolves.toMatchObject({ sessionClosed: true });
        // Through the Playwright launcher, never the binding's own methods: it reconnects by id, and launches with a 60 s keep_alive.
        expect(vi.mocked(connect)).toHaveBeenLastCalledWith(env.BROWSER, "gone");
        expect(vi.mocked(launch)).toHaveBeenLastCalledWith(env.BROWSER, { keep_alive: 60_000 });
    });

    it("leaves the caller's session open when its reconnect is late, and says nothing of it closing", async () => {
        const { env, pending, started } = binding();
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(18_000);

        const answer = await response;

        expect(answer.status).toBe(504);
        await expect(answer.json()).resolves.not.toHaveProperty("sessionClosed");

        const close = vi.fn(async () => undefined);

        expect(started).toStrictEqual(["connect"]);
        pending[0]?.({ close, sessionId: () => "kept" });
        await vi.advanceTimersByTimeAsync(0);

        expect(close).not.toHaveBeenCalled();
    });

    it("closes a browser it launched when its page cannot be set up, but not the caller's reconnected one", async () => {
        const { env, pending } = binding();
        const launchedClose = vi.fn(async () => undefined);
        const launched = post(env, "/login", { ...LOGIN, budgetMs: 20_000 });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(brokenBrowser(launchedClose, "new"));

        const launchedAnswer = await launched;

        expect(launchedAnswer.status).toBe(500);
        expect(launchedClose).toHaveBeenCalledOnce();

        const connectedClose = vi.fn(async () => undefined);
        const connected = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(0);
        pending[1]?.(brokenBrowser(connectedClose, "kept"));

        const connectedAnswer = await connected;

        expect(connectedAnswer.status).toBe(500);
        await expect(connectedAnswer.json()).resolves.not.toHaveProperty("sessionClosed");
        expect(connectedClose).not.toHaveBeenCalled();
    });

    it("answers a browser that takes no interception, while the call has lists, as a sign-in that typed nothing, and leaves the caller's browser open", async () => {
        const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
        const { env, pending } = binding();
        const close = vi.fn(async () => undefined);
        const page = {
            context: () => {
                return { route: async () => undefined };
            },
            setDefaultTimeout: () => undefined,
            url: () => "about:blank",
        };
        const browser = {
            close,
            contexts: () => [{ pages: () => [page] }],
            newBrowserCDPSession: async () => {
                throw new Error("Not allowed");
            },
            sessionId: () => "kept",
        };
        const answer = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "kept", sites: { block: ["ads.example"] } });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(browser);

        const response = await answer;

        expect(response.status).toBe(403);
        expect(response.headers.get("x-browser-action")).toBe("not-run");
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("could not be held"), sessionId: "kept", success: false });
        expect(close).not.toHaveBeenCalled();
        logged.mockRestore();
    });

    it("says the caller's session is closed when its reconnect failed and the browser launched instead cannot be set up", async () => {
        const { env, pending } = binding();

        env.BROWSER.connectSession = async () => {
            throw new Error("session gone");
        };

        const answer = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "gone" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(brokenBrowser(async () => undefined, "new"));

        const response = await answer;

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toMatchObject({ sessionClosed: true, success: false });
    });

    /** Signs in on `sessionId` with a page whose lock never sets up (its sockets are never gated), so the session must be closed. */
    const mustClose = async (close: () => Promise<void>, sessionId: string) => {
        const { env, pending, started } = binding();
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(stallingBrowser(close, sessionId));
        await vi.advanceTimersByTimeAsync(20_000);

        return { answer: await response, env, started };
    };

    /** Whether a call on `sessionId` gets to the browser: one refused as busy never connects. */
    const isFree = async ({ env, started }: Awaited<ReturnType<typeof mustClose>>, sessionId: string): Promise<boolean> => {
        const before = started.length;

        post(env, "/action", { action: "extract", sessionId }).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);

        return started.length > before;
    };

    it("says the session is closed once its close is confirmed, and lets go of it", async () => {
        const close = vi.fn(async () => undefined);
        const signedIn = await mustClose(close, "closed");
        const { answer } = signedIn;

        expect(answer.status).toBe(200);
        await expect(answer.json()).resolves.toMatchObject({
            error: expect.stringContaining("so the browser session was closed"),
            sessionClosed: true,
            success: false,
        });
        expect(close).toHaveBeenCalledOnce();
        await expect(isFree(signedIn, "closed")).resolves.toBe(true);
    });

    it("never counts a reconnected session closed because it disconnected: only the browser's own close ends it", async () => {
        const { env, pending } = binding();
        const { contexts } = stallingBrowser(async () => undefined, "kept");
        const disconnect = vi.fn(async () => undefined);
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(0);
        // `close()` resolves, but the browser takes no `Browser.close`: its session may go on with the page.
        pending[0]?.({
            close: disconnect,
            contexts,
            newBrowserCDPSession: async () => {
                throw new Error("no CDP session");
            },
            sessionId: () => "kept",
        });
        await vi.advanceTimersByTimeAsync(20_000);

        const answer = await response;
        const answered = (await answer.json()) as { sessionClosed?: boolean; sessionCloseUnconfirmed?: boolean; success?: boolean };

        expect(answered).toMatchObject({ sessionCloseUnconfirmed: true, success: false });
        expect(answered).not.toHaveProperty("sessionClosed", true);
        expect(disconnect).toHaveBeenCalled();
    });

    it("types nothing, and answers 503, when the lock does not answer the arm a sign-in needs before it starts on the page", async () => {
        const { env, lock, pending } = binding();
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "unarmed" });
        const close = vi.fn(async () => undefined);
        const browser = stallingBrowser(close, "unarmed");
        const pages = vi.spyOn(browser, "contexts");

        await vi.advanceTimersByTimeAsync(0);
        // The session's take was answered; the lock is out of reach from here.
        lock.control.reachable = false;
        pending[0]?.(browser);
        await vi.advanceTimersByTimeAsync(20_000);

        const answer = await response;

        expect(answer.status).toBe(503);
        await expect(answer.json()).resolves.toMatchObject({ error: expect.stringContaining("nothing was typed"), success: false });
        // The page was set up, but nothing was typed: the sign-in never started on it.
        expect(pages).toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
    });

    it("keeps a session whose close ends after the answer held until it ends", async () => {
        const closed = Promise.withResolvers<undefined>();
        const signedIn = await mustClose(async () => closed.promise, "late");

        await expect(signedIn.answer.json()).resolves.toMatchObject({ sessionCloseUnconfirmed: true });
        await expect(isFree(signedIn, "late")).resolves.toBe(false);

        closed.resolve(undefined);
        // The hold is let go of once the close ends, by a call to the lock.
        await vi.advanceTimersByTimeAsync(0);

        await expect(isFree(signedIn, "late")).resolves.toBe(true);
    });

    it("answers by the deadline, leaving the margin to the answer, when the close ends only within that margin", async () => {
        const { env, pending } = binding();
        const context = {
            route: async () => undefined,
            routeWebSocket: async () =>
                new Promise<void>(() => {
                    // Never settles.
                }),
        };
        const page = { close: async () => undefined, context: () => context, setDefaultTimeout: () => undefined, url: () => "about:blank" };
        let wasAnswered = false;
        // Past the deadline, within the margin.
        const closedAt = Date.now() + 18_500;
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "slow" }).finally(() => {
            wasAnswered = true;
        });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({
            close: async () =>
                new Promise<void>((resolve) => {
                    setTimeout(resolve, closedAt - Date.now());
                }),
            contexts: () => [{ pages: () => [page] }],
            sessionId: () => "slow",
        });
        // The budget less the margin: the deadline.
        await vi.advanceTimersByTimeAsync(18_000);

        expect(wasAnswered).toBe(true);

        const answer = await response;

        await expect(answer.json()).resolves.toMatchObject({ sessionCloseUnconfirmed: true, success: false });
    });

    it.each([
        ["confirms a close that ends quickly", "quick", 200, { sessionClosed: true }],
        ["says a close that does not end quickly may still be open", "slow", 10_000, { sessionCloseUnconfirmed: true }],
    ])("%s for a sign-in that fails right at its deadline, answering within the margin", async (_what, sessionId, closeMs, expected) => {
        vi.mocked(signIn).mockImplementationOnce(async (_page, { deadline }) => {
            await new Promise((resolve) => {
                setTimeout(resolve, deadline - Date.now());
            });

            return { error: "The password could not be cleared from the page in time", sessionClosed: true, submitted: true, success: false };
        });

        const { env, pending } = binding();
        const close = vi.fn(
            async () =>
                new Promise<void>((resolve) => {
                    setTimeout(resolve, closeMs);
                }),
        );
        // The budget: the deadline and the margin after it.
        const answerBy = Date.now() + 20_000;
        let answeredAt = Infinity;
        const response = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId }).finally(() => {
            answeredAt = Date.now();
        });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(stallingBrowser(close, sessionId));
        await vi.advanceTimersByTimeAsync(20_000);

        expect(answeredAt).toBeLessThanOrEqual(answerBy);
        expect(close).toHaveBeenCalledOnce();
        const answer = await response;

        await expect(answer.json()).resolves.toMatchObject({ ...expected, success: false });
    });

    it.each([
        [
            "does not end",
            "stalled",
            async () =>
                new Promise<void>(() => {
                    // Never settles.
                }),
        ],
        [
            "fails",
            "failed",
            async () => {
                throw new Error("close failed");
            },
        ],
    ])("answers within its budget when closing a session it must close %s, says it may still be open, and keeps it held", async (_how, sessionId, onClose) => {
        const close = vi.fn(onClose);
        const { answer, env } = await mustClose(close, sessionId);

        expect(answer.status).toBe(200);

        const body: unknown = await answer.json();

        expect(body).toMatchObject({ error: expect.stringContaining("may still be open"), sessionCloseUnconfirmed: true, success: false });
        expect(body).not.toHaveProperty("sessionClosed");
        expect(body).not.toHaveProperty("sessionId");
        expect(close).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(60_000);

        const action = await post(env, "/action", { action: "extract", sessionId });

        expect(action.status).toBe(409);
    });
});

describe("the session hold every isolate shares", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** A second instance of the Worker, as another isolate runs it: none of its module state is this one's. */
    const otherIsolate = async () => {
        vi.resetModules();

        const other = await import("./index");

        return other.default;
    };

    it("refuses an action another isolate is asked for while a sign-in holds the session, before it connects", async () => {
        const { env, pending, started } = binding();
        const other = await otherIsolate();
        const signingIn = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "shared" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(stallingBrowser(async () => undefined, "shared"));
        await vi.advanceTimersByTimeAsync(0);

        const action = await post(env, "/action", { action: "extract", sessionId: "shared" }, other);

        expect(action.status).toBe(409);
        await expect(action.json()).resolves.toMatchObject({ error: expect.stringContaining("signing in"), success: false });
        expect(started).toStrictEqual(["connect"]);

        await vi.advanceTimersByTimeAsync(20_000);
        await signingIn;

        // Once the sign-in let go, the other isolate's action runs.
        post(env, "/action", { action: "extract", sessionId: "shared" }, other).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);

        expect(started).toStrictEqual(["connect", "connect"]);
    });

    it("refuses a sign-in while another isolate's action holds the session", async () => {
        const { env, started } = binding();
        const other = await otherIsolate();

        // An action that never ends: the session stays in use.
        post(env, "/action", { action: "extract", sessionId: "busy" }, other).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);

        let isAnswered = false;
        const answer = post(env, "/login", { ...LOGIN, sessionId: "busy" }).finally(() => {
            isAnswered = true;
        });

        // It waits a moment for the other call (a person's frame lets go within a second or two), then refuses.
        await vi.advanceTimersByTimeAsync(5000);
        expect(isAnswered).toBe(false);
        await vi.advanceTimersByTimeAsync(10_000);

        const login = await answer;

        expect(login.status).toBe(409);
        expect(started).toStrictEqual(["connect"]);
    });

    it("refuses at once, without waiting for the other call, a sign-in whose budget leaves no time to wait", async () => {
        const { env, started } = binding();
        const other = await otherIsolate();

        post(env, "/action", { action: "extract", sessionId: "busy" }, other).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);

        let isAnswered = false;
        const answer = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "busy" }).finally(() => {
            isAnswered = true;
        });

        await vi.advanceTimersByTimeAsync(0);
        expect(isAnswered).toBe(true);
        await expect(answer).resolves.toHaveProperty("status", 409);
        expect(started).toStrictEqual(["connect"]);
    });

    it.each([
        ["/login", { ...LOGIN, sessionId: "away" }],
        ["/action", { action: "extract", sessionId: "away" }],
    ])("refuses %s on a session, before it connects, when the lock does not answer", async (path, body) => {
        const { env, lock, started } = binding();

        lock.control.reachable = false;

        const answer = post(env, path, body);

        await vi.advanceTimersByTimeAsync(3000);

        const response = await answer;

        expect(response.status).toBe(503);
        // Nothing ran: the backend gives the action's rate-limit charge back.
        expect(response.headers.get("x-browser-action")).toBe(path === "/action" ? "not-run" : null);
        expect(started).toStrictEqual([]);
    });

    it("keeps an action's result when only the release is slow to answer, its hold intact all along", async () => {
        const { env, lock, pending } = binding();
        const answer = post(env, "/action", { action: "extract", sessionId: "slow" });

        await vi.advanceTimersByTimeAsync(0);
        lock.control.reachable = false;
        pending[0]?.(brokenBrowser(async () => undefined, "slow"));
        await vi.advanceTimersByTimeAsync(3000);

        const response = await answer;

        // The action's own answer (its page could not be set up), not a withheld one.
        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toStrictEqual({ error: "no page", success: false });
    });

    it("stops an action whose hold may lapse, closing its browser before the lease ends, and withholds its result", async () => {
        const { env, lock, pending } = binding();
        const evaluating = Promise.withResolvers<string>();
        const close = vi.fn(async () => {
            evaluating.reject(new Error("Target page, context or browser has been closed"));
        });
        const context = { route: async () => undefined };
        const page = {
            context: () => context,
            evaluate: async () => evaluating.promise,
            frames: () => [],
            setDefaultTimeout: () => undefined,
            url: () => "https://example.com/",
        };
        const answer = post(env, "/action", { action: "extract", sessionId: "lost" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close, contexts: () => [{ pages: () => [page] }], sessionId: () => "lost" });
        await vi.advanceTimersByTimeAsync(0);
        lock.control.reachable = false;
        // Given up 10 s before the 30 s lease could lapse: a sign-in can take the session only after it (and its drain).
        await vi.advanceTimersByTimeAsync(20_000);

        expect(close).toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(3000);

        const response = await answer;

        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toStrictEqual({ error: expect.stringContaining("result is withheld"), success: false });
    });

    it("answers 404 SESSION_GONE for a reconnect-only action whose session is gone, and launches nothing", async () => {
        const launchBrowser = vi.fn();
        const env = {
            BROWSER: {
                connectSession: async () => {
                    throw new Error("no such session");
                },
                launch: launchBrowser,
            },
            NODE_ENV: "test",
            SESSION_LOCK: lockNamespace().namespace,
        };
        const response = await post(env as never, "/action", { action: "screenshot", reconnectOnly: true, sessionId: "reaped" });

        expect(response.status).toBe(404);
        expect(response.headers.get("x-browser-action")).toBe("not-run");
        await expect(response.json()).resolves.toMatchObject({ code: "SESSION_GONE", success: false });
        expect(launchBrowser).not.toHaveBeenCalled();
    });

    it("gives a reconnected session's screenshot the page's own viewport, after a scroll too", async () => {
        const { env, pending } = binding();
        const page = {
            context: () => {
                return { route: async () => undefined };
            },
            evaluate: async () => {
                return { height: 844, width: 390 };
            },
            frames: () => [],
            screenshot: vi.fn(async () => new Uint8Array([1, 2, 3])),
            setDefaultTimeout: () => undefined,
            title: async () => "A page",
            url: () => "https://example.com/scrolled#below",
            // A reconnected session: Playwright knows no viewport size of its own.
            viewportSize: () => null,
        };
        const answer = post(env, "/action", { action: "screenshot", fullPage: false, reconnectOnly: true, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close: async () => undefined, contexts: () => [{ pages: () => [page] }], sessionId: () => "kept" });

        const response = await answer;

        await expect(response.json()).resolves.toMatchObject({
            screenshot: "AQID",
            sessionId: "kept",
            success: true,
            url: "https://example.com/scrolled#below",
            viewport: { height: 844, width: 390 },
        });
        expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ fullPage: false }));
    });

    it("takes a person's frame of the page without guarding the browser: no interception, route or worker stop for a read that navigates nowhere", async () => {
        const { env, pending } = binding();
        const route = vi.fn(async () => undefined);
        const newBrowserCDPSession = vi.fn(async () => {
            throw new Error("A read takes no session of its own");
        });
        const page = {
            context: () => {
                return { newCDPSession: newBrowserCDPSession, pages: () => [page], route };
            },
            evaluate: async () => {
                return { height: 844, width: 390 };
            },
            frames: () => [],
            screenshot: async () => new Uint8Array([1, 2, 3]),
            setDefaultTimeout: () => undefined,
            title: async () => "A page",
            url: () => "https://example.com/",
            viewportSize: () => null,
        };
        const answer = post(env, "/action", { action: "screenshot", reconnectOnly: true, sessionId: "kept", sites: { block: ["ads.example"] } });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close: async () => undefined, contexts: () => [{ pages: () => [page] }], newBrowserCDPSession, sessionId: () => "kept" });

        const response = await answer;

        await expect(response.json()).resolves.toMatchObject({ screenshot: "AQID", success: true });
        expect(response.headers.get("x-browser-unguarded")).toBeNull();
        expect(newBrowserCDPSession).not.toHaveBeenCalled();
        expect(route).not.toHaveBeenCalled();
    });

    it.each(["click", "type", "navigate", "extract", "scroll"])("refuses a reconnect-only %s, which would run on a browser nothing guards", async (action) => {
        const { env } = binding();
        const response = await post(env, "/action", {
            action,
            reconnectOnly: true,
            selector: "#go",
            sessionId: "kept",
            url: "https://example.com/",
        });

        expect(response.status).toBe(400);
        expect(response.headers.get("x-browser-action")).toBe("not-run");
    });

    it("answers a failure, not a gone session, when a reconnect-only connect fails on a session the provider still lists", async () => {
        const env = {
            BROWSER: {
                connectSession: async () => {
                    throw new Error("connect timed out");
                },
                launch: vi.fn(),
                sessions: async () => [{ sessionId: "alive" }],
            },
            NODE_ENV: "test",
            SESSION_LOCK: lockNamespace().namespace,
        };
        const response = await post(env as never, "/action", { action: "screenshot", reconnectOnly: true, sessionId: "alive" });

        expect(response.status).toBe(500);
        expect(env.BROWSER.launch).not.toHaveBeenCalled();
    });

    it("takes a screenshot over the caller's byte cap again at a lower quality", async () => {
        const { env, pending } = binding();
        const page = {
            context: () => {
                return { route: async () => undefined };
            },
            evaluate: async () => {
                return { height: 844, width: 390 };
            },
            frames: () => [],
            screenshot: vi.fn(async ({ quality }: { quality: number }) => new Uint8Array(quality === 40 ? 10 : 100)),
            setDefaultTimeout: () => undefined,
            title: async () => "A page",
            url: () => "https://example.com/",
            viewportSize: () => null,
        };
        const answer = post(env, "/action", { action: "screenshot", maxBytes: 50, reconnectOnly: true, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close: async () => undefined, contexts: () => [{ pages: () => [page] }], sessionId: () => "kept" });

        const response = await answer;

        await expect(response.json()).resolves.toMatchObject({ screenshot: Buffer.alloc(10).toString("base64"), success: true });
        expect(page.screenshot).toHaveBeenLastCalledWith(expect.objectContaining({ quality: 40 }));
    });

    it("refuses a screenshot that does not fit the caller's cap even at the lowest quality, and sends no image", async () => {
        const { env, pending } = binding();
        const page = {
            context: () => {
                return { route: async () => undefined };
            },
            evaluate: async () => {
                return { height: 844, width: 390 };
            },
            frames: () => [],
            screenshot: vi.fn(async () => new Uint8Array(100)),
            setDefaultTimeout: () => undefined,
            title: async () => "A page",
            url: () => "https://example.com/",
            viewportSize: () => null,
        };
        const answer = post(env, "/action", { action: "screenshot", maxBytes: 50, reconnectOnly: true, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close: async () => undefined, contexts: () => [{ pages: () => [page] }], sessionId: () => "kept" });

        const response = await answer;
        const body = await response.json();

        expect(body).toMatchObject({ success: false });
        expect(body).not.toHaveProperty("screenshot");
        expect(page.screenshot).toHaveBeenLastCalledWith(expect.objectContaining({ quality: 20 }));
    });

    it("opens no page for a reconnect-only action on a browser that has none, and runs nothing", async () => {
        const { env, pending } = binding();
        const newPage = vi.fn();
        const answer = post(env, "/action", { action: "screenshot", reconnectOnly: true, sessionId: "empty" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close: async () => undefined, contexts: () => [{ pages: () => [] }], newPage, sessionId: () => "empty" });

        const response = await answer;

        expect(response.status).toBe(422);
        expect(response.headers.get("x-browser-action")).toBe("not-run");
        expect(newPage).not.toHaveBeenCalled();
    });

    it("drops a viewport a page script overwrote with something other than a number", async () => {
        const { env, pending } = binding();
        const page = {
            context: () => {
                return { route: async () => undefined };
            },
            evaluate: async () => {
                return { height: 844, width: "x" };
            },
            frames: () => [],
            screenshot: vi.fn(async () => new Uint8Array([1, 2, 3])),
            setDefaultTimeout: () => undefined,
            title: async () => "A page",
            url: () => "https://example.com/",
            viewportSize: () => null,
        };
        const answer = post(env, "/action", { action: "screenshot", reconnectOnly: true, sessionId: "kept" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.({ close: async () => undefined, contexts: () => [{ pages: () => [page] }], sessionId: () => "kept" });

        const response = await answer;
        const body = await response.json();

        expect(body).toMatchObject({ success: true });
        expect(body).not.toHaveProperty("viewport");
    });

    it("refuses a reconnect-only action that names no session, before any browser opens", async () => {
        const { env, started } = binding();
        const response = await post(env, "/action", { action: "screenshot", reconnectOnly: true });

        expect(response.status).toBe(400);
        expect(started).toStrictEqual([]);
    });

    it("answers 410 with SESSION_RETIRED, not a busy 409, for a session retired for good", async () => {
        const { env, pending } = binding();
        const lingering = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "old" });

        await vi.advanceTimersByTimeAsync(0);
        // A close that never ends: the hold lingers, then lapses, and retires the session.
        pending[0]?.(
            stallingBrowser(
                async () =>
                    new Promise<void>(() => {
                        // Never settles.
                    }),
                "old",
            ),
        );
        await vi.advanceTimersByTimeAsync(20_000);
        await lingering;
        await vi.advanceTimersByTimeAsync(200_000);

        for (const [path, body] of [
            ["/action", { action: "extract", sessionId: "old" }],
            ["/login", { ...LOGIN, sessionId: "old" }],
        ] as const) {
            const response = await post(env, path, body);

            expect(response.status).toBe(410);
            await expect(response.json()).resolves.toMatchObject({ code: "SESSION_RETIRED", success: false });
        }
    });

    it("keeps a sign-in's hold past its answer while a reconnect it gave up on is still setting up", async () => {
        const { env, pending } = binding();
        const signingIn = post(env, "/login", { ...LOGIN, budgetMs: 20_000, sessionId: "late" });

        await vi.advanceTimersByTimeAsync(18_000);

        const answered = await signingIn;
        // The reconnect is still pending: no action reaches the session.
        const refused = await post(env, "/action", { action: "extract", sessionId: "late" });

        expect(answered.status).toBe(504);
        expect(refused.status).toBe(409);

        pending[0]?.(brokenBrowser(async () => undefined, "late"));
        await vi.advanceTimersByTimeAsync(0);

        post(env, "/action", { action: "extract", sessionId: "late" }).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);

        expect(pending).toHaveLength(2);
    });

    it("closes the browser when the sign-in's hold can no longer be renewed, before it could lapse, and says the session may be open", async () => {
        const { env, lock, pending } = binding();
        const close = vi.fn(async () => undefined);
        const response = post(env, "/login", { ...LOGIN, budgetMs: 60_000, sessionId: "unrenewed" });

        await vi.advanceTimersByTimeAsync(0);
        pending[0]?.(stallingBrowser(close, "unrenewed"));
        await vi.advanceTimersByTimeAsync(0);
        lock.control.reachable = false;
        // The lease is 30 s from the take: given up 10 s before it.
        await vi.advanceTimersByTimeAsync(19_000);

        expect(close).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1000);

        expect(close).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(40_000);

        const answer = await response;

        await expect(answer.json()).resolves.toMatchObject({
            error: expect.stringContaining("could not be kept"),
            sessionCloseUnconfirmed: true,
            success: false,
        });
    });
});

describe("the sites a call may open", () => {
    interface Paused {
        frameId: string;
        request: { url: string };
        requestId: string;
        resourceType: string;
    }

    interface Answer {
        content?: string;
        error?: string;
        success: boolean;
    }

    interface Asked {
        /** The frame asking: the page's own unless it says another. */
        frameId?: string;
        type: string;
        url: string;
    }

    let sessions = 0;

    beforeEach(() => {
        sessions += 1;
    });

    /** A browser on `at` whose guard is asked about `requests` while the page loads or is clicked. A click opens the `windows`. */
    const guardedBrowser = (at: string, requests: Asked[], answers: string[] = [], windows: string[] = [], framed: string[] = []) => {
        const sessionId = `sites-${String(sessions)}`;
        const mainFrame = { url: () => current };
        const frames = [
            mainFrame,
            ...framed.map((address) => {
                return { url: () => address };
            }),
        ];
        let onPaused: ((event: Paused) => void) | undefined;
        let current = at;
        let tabs = ["main"];
        const ask = () => {
            for (const { frameId = "main", type, url } of requests) {
                onPaused?.({ frameId, request: { url }, requestId: url, resourceType: type });
            }
        };
        const context = {
            newCDPSession: async () => {
                return {
                    on: () => undefined,
                    send: async () => {
                        return { targetInfo: { targetId: "main" } };
                    },
                };
            },
            pages: () => [page],
            route: async () => undefined,
        };
        const page = {
            click: async () => {
                ask();
                tabs = ["main", ...windows];

                if (windows.length === 0) {
                    current = "chrome-error://chromewebdata/";
                }
            },
            context: () => context,
            evaluate: async () => "text",
            frames: () => frames,
            goto: async () => {
                ask();

                throw new Error("page.goto: net::ERR_BLOCKED_BY_CLIENT at https://good.example/");
            },
            mainFrame: () => mainFrame,
            setDefaultTimeout: () => undefined,
            title: async () => "A page",
            url: () => current,
            waitForLoadState: async () => undefined,
            waitForTimeout: async () => undefined,
            waitForURL: async () => undefined,
        };

        return {
            close: async () => undefined,
            contexts: () => [{ pages: () => [page] }],
            newBrowserCDPSession: async (): Promise<unknown> => {
                return {
                    on: (_event: string, listener: (event: Paused) => void) => {
                        onPaused = listener;
                    },
                    send: async (method: string, { requestId }: { requestId?: string } = {}) => {
                        if (requestId !== undefined) {
                            answers.push(`${method} ${requestId}`);
                        }

                        return {
                            targetInfos: tabs.map((targetId) => {
                                return { targetId, type: "page", url: "https://good.example/" };
                            }),
                        };
                    },
                };
            },
            sessionId: () => sessionId,
        };
    };

    const respond = async (body: Body, browser: ReturnType<typeof guardedBrowser>): Promise<Response> => {
        const { env, pending } = binding();
        const answer = post(env, "/action", { sessionId: browser.sessionId(), ...body });

        await vi.waitFor(() => expect(pending).toHaveLength(1));
        pending[0]?.(browser as never);

        return await answer;
    };

    const send = async (body: Body, browser: ReturnType<typeof guardedBrowser>): Promise<Answer> => {
        const response = await respond(body, browser);

        return await response.json();
    };

    const sites = { allow: ["*.good.example"], block: ["ads.good.example"] };
    const elsewhere = 'Domain "elsewhere.example" is not in your allowed domains list';

    it("holds each page and frame to the lists, and every request to the private-address check, and says why a page did not open", async () => {
        const answers: string[] = [];
        const requests = [
            { type: "Document", url: "https://good.example/" },
            { type: "Image", url: "https://cdn.example/logo.png" },
            { type: "Image", url: "http://169.254.169.254/latest" },
            { frameId: "frame", type: "Document", url: "https://ads.good.example/" },
            { type: "Document", url: "https://elsewhere.example/" },
        ];
        const answer = await send({ action: "navigate", sites, url: "https://good.example/" }, guardedBrowser("about:blank", requests, answers));

        expect(answers).toStrictEqual([
            "Fetch.continueRequest https://good.example/",
            "Fetch.continueRequest https://cdn.example/logo.png",
            "Fetch.failRequest http://169.254.169.254/latest",
            "Fetch.failRequest https://ads.good.example/",
            "Fetch.failRequest https://elsewhere.example/",
        ]);
        expect(answer).toMatchObject({ error: `Redirected to blocked URL: ${elsewhere}`, success: false });
    });

    it("does not take a refused frame for the reason the page itself did not load", async () => {
        const browser = guardedBrowser("about:blank", [{ frameId: "frame", type: "Document", url: "https://elsewhere.example/" }]);

        await expect(send({ action: "navigate", sites, url: "https://good.example/" }, browser)).resolves.toMatchObject({
            error: expect.not.stringContaining("elsewhere.example"),
            success: false,
        });
    });

    it.each([
        ["the page", "main", []],
        ["a window of its own", "window", ["window"]],
    ])("does not call a click done that led to a page that was not opened, in %s", async (_where, frameId, windows) => {
        const browser = guardedBrowser("https://good.example/", [{ frameId, type: "Document", url: "https://elsewhere.example/" }], [], windows);

        await expect(send({ action: "click", selector: "#go", sites }, browser)).resolves.toMatchObject({
            error: expect.stringContaining(elsewhere),
            success: false,
        });
    });

    it("runs nothing on a page the browser moved to between two calls, and says so for the charge", async () => {
        const browser = guardedBrowser("https://elsewhere.example/", []);
        const refused = await respond({ action: "extract", sites }, browser);

        expect(refused.status).toBe(403);
        expect(refused.headers.get("x-browser-action")).toBe("not-run");
        await expect(refused.json()).resolves.toMatchObject({ error: expect.stringContaining("nothing was run"), success: false });
        // Without lists only a private address is refused there.
        await expect(send({ action: "extract" }, browser)).resolves.toMatchObject({ content: "text", success: true });
    });

    it.each([
        ["a blocked site", "https://ads.good.example/", "is blocked by your settings"],
        ["a site that is not allowed", "https://elsewhere.example/", "is not in your allowed domains list"],
        ["a private address", "http://169.254.169.254/latest", "is blocked for security reasons"],
    ])("runs nothing on an allowed page whose frame was set to %s between two calls", async (_what, frame, reason) => {
        const browser = guardedBrowser("https://good.example/", [], [], [], [frame, "about:blank"]);
        const refused = await respond({ action: "screenshot", sites }, browser);

        expect(refused.status).toBe(403);
        expect(refused.headers.get("x-browser-action")).toBe("not-run");
        await expect(refused.json()).resolves.toMatchObject({ error: expect.stringContaining(reason), success: false });
    });

    it.each([
        ["the page", "https://elsewhere.example/", [], "is not in your allowed domains list"],
        ["a frame of the page", "https://good.example/", ["http://169.254.169.254/latest/meta-data/"], "is blocked for security reasons"],
        ["a frame of the page", "https://good.example/", ["https://ads.good.example/"], "is blocked by your settings"],
    ])("shows a person no still frame when %s moved to a refused address since the last call", async (_what, at, framed, reason) => {
        const browser = guardedBrowser(at, [], [], [], framed);
        const refused = await respond({ action: "screenshot", reconnectOnly: true, sites }, browser);

        expect(refused.status).toBe(403);
        expect(refused.headers.get("x-browser-action")).toBe("not-run");
        await expect(refused.json()).resolves.toMatchObject({ error: expect.stringContaining(reason), success: false });
    });

    it("runs on an allowed page whose frames are allowed too", async () => {
        const browser = guardedBrowser("https://good.example/", [], [], [], ["https://cdn.good.example/widget", "about:blank"]);

        await expect(send({ action: "extract", sites }, browser)).resolves.toMatchObject({ success: true });
    });

    it.each(["https://localhost/", "https://foo.localhost/", "https://a.b.localhost./", "https://LOCALHOST../"])(
        "refuses this machine's own name (%s)",
        async (url) => {
            const { env } = binding();
            const response = await post(env, "/action", { action: "navigate", url });

            await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("is blocked for security reasons"), success: false });
        },
    );

    it("goes on without lists in a browser that takes no interception, tells of it once, and runs nothing with them", async () => {
        const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
        const browser = {
            ...guardedBrowser("https://good.example/", []),
            newBrowserCDPSession: async () => {
                throw new Error("Not allowed: é");
            },
        };
        const first = await respond({ action: "extract" }, browser);
        const second = await respond({ action: "extract" }, browser);

        await expect(first.json()).resolves.toMatchObject({ success: true });
        expect(decodeURIComponent(first.headers.get("x-browser-unguarded") ?? "")).toBe("Error: Not allowed: é");
        expect(second.headers.has("x-browser-unguarded")).toBe(false);
        expect(logged).toHaveBeenCalledOnce();

        const held = await respond({ action: "extract", sites }, browser);

        expect(held.status).toBe(403);
        expect(held.headers.get("x-browser-action")).toBe("not-run");
        await expect(held.json()).resolves.toMatchObject({ error: expect.stringContaining("could not be held"), success: false });
        logged.mockRestore();
    });

    it("does not wait for a browser that never answers the interception", async () => {
        const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
        const browser = { ...guardedBrowser("https://good.example/", []), newBrowserCDPSession: async () => await new Promise<never>(() => {}) };

        const { env, pending } = binding();
        const answer = post(env, "/action", { action: "extract", sessionId: browser.sessionId() });

        await vi.waitFor(() => expect(pending).toHaveLength(1));
        vi.useFakeTimers();
        pending[0]?.(browser);
        await vi.advanceTimersByTimeAsync(INTERCEPTION_MS);
        vi.useRealTimers();

        const response = await answer;

        await expect(response.json()).resolves.toMatchObject({ success: true });
        expect(decodeURIComponent(response.headers.get("x-browser-unguarded") ?? "")).toContain("did not answer within");
        logged.mockRestore();
    });
});

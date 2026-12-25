import type { IncomingMessage } from "node:http";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerEndpoint } from "./client";
import { UnreachableError } from "./client";
import type { ServerProbe } from "./probe";
import { NoServerError } from "./refusals";
import type { Dispatch, RouterOptions, Servers, Wait } from "./router";
import { Router } from "./router";

type Outcome = number | "drop" | "refuse";

let clock: number;

/** Servers `a` (falls back to `b`) and `b`; `outcomes` says how each answers, the last one from then on. */
const setup = (outcomes: Record<string, Outcome[]>, overrides: Partial<Servers> = {}, options: Partial<RouterOptions> = {}) => {
    const sent: { model?: string; server: string }[] = [];
    const send = vi.fn(async (endpoint: Pick<ServerEndpoint, "key">, url: string, { body }: { body?: Buffer | string } = {}) => {
        const server = new URL(url).hostname;
        const list = outcomes[server] ?? ["refuse"];
        const outcome = list.length > 1 ? list.shift() : list[0];

        sent.push({ server, ...(body !== undefined && { model: (JSON.parse(String(body)) as { model: string }).model }) });

        if (outcome === "refuse") {
            throw new UnreachableError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
        }

        if (outcome === "drop") {
            throw new Error("socket hang up");
        }

        return { resume: () => undefined, statusCode: outcome } as unknown as IncomingMessage;
    });
    const servers: Servers = {
        endpointOf: (id) => {
            return { baseUrl: `http://${id}/v1` };
        },
        fallbackOf: (id) => (id === "a" ? "b" : undefined),
        limitOf: () => 1,
        nameOf: (id) => id.toUpperCase(),
        probeOf: async () => ({ checkedAt: 0, kind: "Ollama", models: [{ id: "small" }, { id: "big", loaded: true }], state: "ready" }) satisfies ServerProbe,
        ...overrides,
    };
    const router = new Router({
        now: () => clock,
        send,
        servers,
        sleep: async (ms) => {
            clock += ms;
        },
        ...options,
    });

    return { router, sent };
};

const request = (overrides: Partial<Dispatch> = {}): Dispatch => {
    return { body: Buffer.from('{"model":"llama"}'), headers: {}, method: "POST", path: "/chat/completions", priority: "chat", serverId: "a", ...overrides };
};

beforeEach(() => {
    clock = 0;
});

describe(Router, () => {
    it("uses the fallback only while the first server is down, on a model it serves", async () => {
        const { router, sent } = setup({ a: ["refuse", 200], b: [200] });
        const first = await router.dispatch(request());

        expect(first).toMatchObject({ fallbackId: "b", model: "big" });
        first.leave();
        clock += 1000;

        const second = await router.dispatch(request());

        second.leave();
        clock += 60_000;

        const back = await router.dispatch(request());

        expect(back.fallbackId).toBeUndefined();
        expect(sent).toStrictEqual([
            { model: "llama", server: "a" },
            { model: "big", server: "b" },
            // Just found down: not asked again yet.
            { model: "big", server: "b" },
            { model: "llama", server: "a" },
        ]);
    });

    it("keeps the model's name on a fallback that serves it too", async () => {
        const { router, sent } = setup({ a: ["refuse"], b: [200] });

        await router.dispatch(request({ body: Buffer.from('{"model":"small"}') }));
        expect(sent.at(-1)).toStrictEqual({ model: "small", server: "b" });
    });

    it.each([
        ["an error answer", 500],
        ["a refused key", 401],
    ])("hands %s back and asks no other server", async (_label, status) => {
        const { router, sent } = setup({ a: [status], b: [200] });

        await expect(router.dispatch(request())).resolves.toMatchObject({ response: { statusCode: status } });
        expect(sent).toHaveLength(1);
    });

    it("never sends a request again that a server may have taken", async () => {
        const { router, sent } = setup({ a: ["drop"], b: [200] });

        await expect(router.dispatch(request())).rejects.toThrow("socket hang up");
        expect(sent).toHaveLength(1);
    });

    it("waits for a server that is down or still loading, says so, and gives up at the bound", async () => {
        const alone = { fallbackOf: () => undefined };
        const waits: Wait[] = [];
        const { router } = setup({ a: ["refuse", 503, 200] }, alone);

        await expect(
            router.dispatch(
                request({
                    onWait: (wait) => {
                        waits.push(wait);
                    },
                }),
            ),
        ).resolves.toMatchObject({ response: { statusCode: 200 } });
        expect(waits).toStrictEqual([{ serverDown: "A" }, { serverDown: "A" }]);

        const gone = setup({ a: ["refuse"] }, alone, { waitBoundMs: 60_000 });

        await expect(gone.router.dispatch(request())).rejects.toThrow("A did not come back");
        expect(gone.sent.length).toBeGreaterThan(5);
    });

    it("waits for a server that is loading its model instead of using the fallback", async () => {
        const { router, sent } = setup({ a: [503, 200], b: [200] });

        await expect(router.dispatch(request())).resolves.not.toHaveProperty("fallbackId");
        expect(sent.map(({ server }) => server)).toStrictEqual(["a", "a"]);
    });

    it("lets a waiting request in as soon as the limit is raised", async () => {
        let limit = 1;
        const { router } = setup({ a: [200] }, { limitOf: () => limit });

        await router.dispatch(request());

        const next = router.dispatch(request());

        limit = 2;
        router.applyLimits();
        await expect(next).resolves.toMatchObject({ response: { statusCode: 200 } });
    });

    it("frees the place after every failure, and holds it until the answer is read", async () => {
        const { router } = setup({ a: ["drop", 200] }, { fallbackOf: () => undefined });

        await expect(router.dispatch(request())).rejects.toThrow("socket hang up");

        const answer = await router.dispatch(request());
        const waits: Wait[] = [];
        const next = router.dispatch(
            request({
                onWait: (wait) => {
                    waits.push(wait);
                },
            }),
        );

        await vi.waitFor(() => expect(waits).toStrictEqual([{ position: 1 }]));
        expect(router.lineOf("a")).toStrictEqual({ active: 1, waiting: 1 });
        answer.leave();

        const last = await next;

        last.leave();
        expect(router.lineOf("a")).toStrictEqual({ active: 0, waiting: 0 });
    });

    it("refuses a server that was removed, also while the request waited for its turn", async () => {
        let isListed = true;
        const { router, sent } = setup(
            { a: [200] },
            {
                endpointOf: (id) => (isListed ? { baseUrl: `http://${id}/v1` } : undefined),
                fallbackOf: () => undefined,
                nameOf: (id) => (id === "a" ? "A" : undefined),
            },
        );

        await expect(router.dispatch(request({ serverId: "x" }))).rejects.toBeInstanceOf(NoServerError);

        const answer = await router.dispatch(request());
        const next = router.dispatch(request());

        isListed = false;
        answer.leave();
        await expect(next).rejects.toBeInstanceOf(NoServerError);
        expect(sent).toHaveLength(1);
        expect(router.lineOf("a").active).toBe(0);
    });
});

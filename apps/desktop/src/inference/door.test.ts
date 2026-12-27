/* eslint-disable unicorn/no-await-expression-member -- one part of an answer per check reads better than a name for each */
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Door, pageTargetOf } from "./door";
import type { FailureCause, RequestEntry } from "./log";
import type { Servers } from "./router";
import { Router } from "./router";
import type { TestHandler, TestServer } from "./testing";
import { routes, startServer } from "./testing";

const SITE = "https://neore.test";
const ID = "3f2b8c1e-1111-4222-8333-444455556666";
const ASK = JSON.stringify({ messages: [], model: "m" });
const STREAM = JSON.stringify({ messages: [], model: "m", stream: true });

const open: { close: () => Promise<void> | void }[] = [];

afterEach(async () => {
    await Promise.all(open.map(async ({ close }) => await close()));
    open.length = 0;
});

const answer =
    (chunks: string[]): TestHandler =>
    (_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "a=b" });

        for (const chunk of chunks) {
            response.write(`data: ${chunk}\n\n`);
        }

        response.end();
    };

const setup = async (handler: TestHandler, { isPage = true, limit = 1, waitBoundMs = 20_000 } = {}) => {
    const upstream: TestServer = await startServer(handler);
    const servers: Servers = {
        endpointOf: (id) => (id === ID ? { baseUrl: upstream.baseUrl, key: "server-key" } : undefined),
        fallbackOf: () => undefined,
        limitOf: () => limit,
        nameOf: (id) => (id === ID ? "box" : undefined),
        probeOf: async () => undefined,
    };
    const log: RequestEntry[] = [];
    const waits: boolean[] = [];
    const ends: FailureCause[] = [];
    const agent = { refusal: undefined as string | undefined };
    const door = new Door({
        endpointOf: servers.endpointOf,
        log: (entry) => {
            log.push(entry);
        },
        ...(isPage && { origin: SITE }),
        router: new Router({ servers, sleep: async () => await delay(5), waitBoundMs }),
        silentMs: 20,
        targetOf: (pathname) => {
            if (!isPage) {
                return {
                    agent: {
                        model: "m",
                        onEnd: (cause) => {
                            ends.push(cause);
                        },
                        onWait: (isWaiting) => {
                            waits.push(isWaiting);
                        },
                        refusal: () => agent.refusal,
                    },
                    path: pathname,
                    priority: "agent",
                    serverId: ID,
                };
            }

            return pageTargetOf(pathname);
        },
    });
    const port = await door.open();

    open.push({ close: () => door.close() }, upstream);

    return { agent, base: `http://127.0.0.1:${String(port)}${isPage ? `/s/${ID}` : ""}`, door, ends, log, port, upstream, waits };
};

/** Node's own client: unlike `fetch` it sends the Origin and Host it is told to, as a browser or an attacker's program would. */
const ask = async (
    url: string,
    { body, headers = {}, method = body === undefined ? "GET" : "POST" }: { body?: string; headers?: Record<string, string>; method?: string } = {},
) =>
    await new Promise<{ headers: Record<string, unknown>; status: number; text: string }>((resolve, reject) => {
        const request = httpRequest(url, { headers, method }, (response) => {
            let text = "";

            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
                text += chunk;
            });
            response.on("end", () => {
                resolve({ headers: response.headers, status: response.statusCode ?? 0, text });
            });
            response.on("error", reject);
        });

        request.on("error", reject);
        request.end(body);
    });

const page = { origin: SITE };

describe("Door for Neore's page", () => {
    it("hands the answer on, keeps the key and the server's cookies to itself, and logs figures without any text", async () => {
        const { base, log, upstream } = await setup(
            answer(['{"choices":[{"delta":{"content":"secret text"}}]}', '{"choices":[],"usage":{"completion_tokens":3,"prompt_tokens":9}}']),
        );
        const { headers, status, text } = await ask(`${base}/v1/chat/completions`, {
            body: ASK,
            headers: { ...page, authorization: "Bearer guest", cookie: "session=1" },
        });

        expect([status, text.includes("secret text"), headers["set-cookie"], headers["access-control-allow-origin"]]).toStrictEqual([
            200,
            true,
            undefined,
            SITE,
        ]);
        expect(upstream.requests[0]?.headers).toMatchObject({ authorization: "Bearer server-key" });
        expect(upstream.requests[0]?.headers.cookie).toBeUndefined();
        expect(JSON.stringify(text)).not.toContain("server-key");
        await vi.waitFor(() => expect(log).toHaveLength(1));
        expect(log[0]).toMatchObject({ completionTokens: 3, model: "m", promptTokens: 9, serverId: ID, source: "chat", status: 200 });
        expect(JSON.stringify(log)).not.toContain("secret text");
    });

    it.each([
        ["another site", { origin: "https://evil.test" }],
        ["no origin, so no page at all", {}],
        ["a domain pointed at this computer", { host: "evil.test", origin: SITE }],
        ["an opaque origin", { origin: "null" }],
    ])("refuses %s, and asks the server nothing", async (_label, headers) => {
        const { base, upstream } = await setup(answer([]));

        expect((await ask(`${base}/v1/chat/completions`, { body: ASK, headers })).status).toBe(403);
        expect((await ask(`${base}/v1/chat/completions`, { headers, method: "OPTIONS" })).headers["access-control-allow-origin"]).toBeUndefined();
        expect(upstream.requests).toHaveLength(0);
    });

    it.each([
        ["a route that changes the server", "/api/delete", "POST"],
        ["a route no chat needs", "/v1/files", "GET"],
        ["a way around the path", "/v1/../api/pull", "POST"],
        ["another address", "/v1/http://192.168.1.1/", "GET"],
        ["no server", "/../../v1/models", "GET"],
    ])("answers 404 for %s", async (_label, path, method) => {
        const { base, upstream } = await setup(answer([]));

        expect((await ask(`${base}${path}`, { headers: page, method })).status).toBe(404);
        expect(upstream.requests).toHaveLength(0);
    });

    it("answers a question about the models while a reply runs, and tells the next prompt its place", async () => {
        const held: { end?: () => void } = {};
        const { base } = await setup((request, response) => {
            if (request.url === "/v1/models") {
                routes({ "/v1/models": { data: [{ id: "m" }] } })(request, response);
            } else if (held.end) {
                answer(['{"choices":[{"delta":{"content":"second"}}]}'])(request, response);
            } else {
                response.writeHead(200).write("data: {}\n\n");
                held.end = () => response.end();
            }
        });
        const first = ask(`${base}/v1/chat/completions`, { body: STREAM, headers: page });

        await vi.waitFor(() => expect(held.end).toBeDefined());

        const second = ask(`${base}/v1/chat/completions`, { body: STREAM, headers: page });

        expect((await ask(`${base}/v1/models`, { headers: page })).text).toContain('"m"');
        held.end?.();
        await first;

        const { text } = await second;

        expect(text.indexOf('{"neoreWait":{"position":1}}')).toBeLessThan(text.indexOf("second"));
    });

    it("puts a small job behind the chats, and logs it as one", async () => {
        const { base, log } = await setup(answer(["{}"]));

        await ask(`${base.replace("/s/", "/b/")}/v1/chat/completions`, { body: ASK, headers: page });
        await vi.waitFor(() => expect(log[0]).toMatchObject({ source: "background", status: 200 }));
    });

    it("answers a small job that had to wait as one whole answer, and with the status of a refusal", async () => {
        let asked = 0;
        const { base } = await setup((_request, response) => {
            asked += 1;

            if (asked === 1) {
                response.writeHead(503).end();
            } else {
                response.writeHead(asked === 2 ? 200 : 400, { "content-type": "application/json" }).end('{"choices":[]}');
            }
        });
        const url = `${base.replace("/s/", "/b/")}/v1/chat/completions`;
        const body = JSON.stringify({ model: "m", stream: false });

        expect(await ask(url, { body, headers: page })).toMatchObject({ status: 200, text: '{"choices":[]}' });
        expect((await ask(url, { body, headers: page })).status).toBe(400);
    });

    it("tells the page inside the stream why a request that waited failed", async () => {
        let asked = 0;
        const { base, log } = await setup((_request, response) => {
            asked += 1;
            response.writeHead(asked === 1 ? 503 : 400).end('{"error":{"message":"request exceeds the available context size"}}');
        });
        const { status, text } = await ask(`${base}/v1/chat/completions`, { body: STREAM, headers: page });

        expect(status).toBe(200);
        expect(text).toContain('{"neoreWait":{"serverDown":"box"}}');
        expect(text).toContain('"cause":"context-overflow"');
        await vi.waitFor(() => expect(log[0]).toMatchObject({ cause: "context-overflow", status: 400 }));
    });
});

describe("a door and its server", () => {
    it("answers a request line that is no path, and tells no address when the server cannot be asked", async () => {
        const { base, port, upstream } = await setup(answer([]));
        const odd = await new Promise<number>((resolve, reject) => {
            const request = httpRequest({ headers: page, host: "127.0.0.1", path: "//", port }, (response) => {
                response.resume();
                resolve(response.statusCode ?? 0);
            });

            request.on("error", reject);
            request.end();
        });

        expect(odd).toBe(404);
        await upstream.close();

        const { status, text } = await ask(`${base}/v1/models`, { headers: page });

        expect(status).toBe(503);
        expect(text).not.toContain(String(upstream.port));
        expect(text).not.toContain("127.0.0.1");
    });

    it("stays closed when it is closed while it opens", async () => {
        const { door: other } = await setup(answer([]));
        const taken = other.port;
        const { door } = await setup(answer([]));

        door.close();

        const opening = door.open(taken);

        door.close();
        await expect(opening).rejects.toThrow("closed while it opened");
        expect(door.port).toBeUndefined();
    });
});

describe("Door for a coding agent", () => {
    it("refuses every web page, Neore's own too", async () => {
        const { base, upstream } = await setup(answer([]), { isPage: false });

        expect((await ask(`${base}/v1/chat/completions`, { body: ASK, headers: page })).status).toBe(403);
        expect(upstream.requests).toHaveLength(0);
    });

    it("gives the agent the server's own status and error", async () => {
        const { base } = await setup(
            (_request, response) => {
                response.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"bad tool call","type":"x"}}');
            },
            { isPage: false },
        );

        expect(await ask(`${base}/v1/chat/completions`, { body: ASK })).toMatchObject({
            status: 400,
            text: '{"error":{"message":"bad tool call","type":"x"}}',
        });
    });

    it("asks the server for the agent's one model, whatever the request names", async () => {
        const { base, upstream } = await setup(answer(["{}"]), { isPage: false });

        await ask(`${base}/v1/chat/completions`, { body: JSON.stringify({ messages: [], model: "gpt-cloud" }) });
        await ask(`${base}/v1/chat/completions`, { body: ASK });

        expect(upstream.requests.map(({ body }) => (JSON.parse(body) as { model: string }).model)).toStrictEqual(["m", "m"]);
        expect(JSON.parse(upstream.requests[0]?.body ?? "")).toStrictEqual({ messages: [], model: "m" });
    });

    it("keeps an agent's stream alive while the server is down, and says when the wait begins and ends", async () => {
        let asked = 0;
        const { base, ends, waits } = await setup(
            async (request, response) => {
                asked += 1;

                if (asked === 1) {
                    response.writeHead(503).end();
                } else {
                    await delay(100);
                    await answer(['{"choices":[{"delta":{"content":"hi"}}]}'])(request, response);
                }
            },
            { isPage: false },
        );
        const { status, text } = await ask(`${base}/v1/chat/completions`, { body: JSON.stringify({ model: "m", stream: true }) });

        expect(status).toBe(200);
        expect(text.startsWith(": waiting")).toBe(true);
        expect(text).toContain('"content":"hi"');
        expect(text).not.toContain("neoreWait");
        expect(waits).toStrictEqual([true, false]);
        expect(ends).toStrictEqual([]);
    });

    it("tells an agent that already hears the wait why it ended, never with the server's name", async () => {
        const { base, upstream } = await setup(
            async (_request, response) => {
                await delay(60);
                response.writeHead(503).end();
            },
            { isPage: false, waitBoundMs: 5100 },
        );
        const { status, text } = await ask(`${base}/v1/chat/completions`, { body: JSON.stringify({ model: "m", stream: true }) });

        expect(upstream.requests.length).toBeGreaterThan(0);
        expect(status).toBe(200);
        expect(text).toContain('"error"');
        expect(text).not.toContain("5100");
    });

    it("answers a server that stays away in a way the agent does not send again, and sends nothing more once it is told to stop", async () => {
        const { agent, base, ends, upstream } = await setup(answer([]), { isPage: false, waitBoundMs: 1 });

        await upstream.close();
        expect((await ask(`${base}/v1/chat/completions`, { body: ASK })).status).toBe(424);
        await vi.waitFor(() => expect(ends).toStrictEqual(["unreachable"]));

        agent.refusal = "The linked server is away.";

        const refused = await ask(`${base}/v1/chat/completions`, { body: ASK });

        expect(refused.status).toBe(424);
        expect(refused.text).toContain("The linked server is away.");
        expect(ends).toHaveLength(1);
    });

    it("lets an answer that breaks off look broken, and frees the place", async () => {
        let asked = 0;
        const { base, log } = await setup(
            (request, response) => {
                asked += 1;

                if (asked === 1) {
                    response.writeHead(200).write("data: {}\n\n", () => {
                        response.destroy();
                    });
                } else {
                    answer(["{}"])(request, response);
                }
            },
            { isPage: false },
        );

        await expect(ask(`${base}/v1/chat/completions`, { body: ASK })).rejects.toMatchObject({ code: "ECONNRESET" });
        await vi.waitFor(() => expect(log[0]).toMatchObject({ cause: "dropped" }));
        expect((await ask(`${base}/v1/chat/completions`, { body: ASK })).status).toBe(200);
    });

    it("stops the server's work when the agent goes", async () => {
        const upstream = { isClosed: false };
        const { base, log } = await setup(
            (_request, response) => {
                response.writeHead(200).write("data: {}\n\n");
                response.once("close", () => {
                    upstream.isClosed = true;
                });
            },
            { isPage: false },
        );
        const request = httpRequest(`${base}/v1/chat/completions`, { method: "POST" }, (response) => {
            response.once("data", () => {
                request.destroy();
            });
            response.on("error", () => undefined);
        });

        request.on("error", () => undefined);
        request.end(ASK);
        await vi.waitFor(() => expect(upstream.isClosed).toBe(true));
        await vi.waitFor(() => expect(log[0]).toMatchObject({ cause: "cancelled" }));
    });
});

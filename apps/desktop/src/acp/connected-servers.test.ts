/**
 * The local end of the person's MCP servers (`connected-servers.ts`), spoken to over its real loopback socket as `neore-host mcp-bridge` speaks to it,
 * with the backend replaced by a function. The backend's rules are tested in `backend/lunora/acp/mcp-proxy.test.ts`.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import type { McpServerStdio } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ServerCallAnswer, ServerCallQuestion } from "./connected-servers";
import { ConnectedServers } from "./connected-servers";

type Asked = Record<string, unknown> & { request: string };

let directory: string;
let asked: Asked[];
let answers: (fields: Asked) => Promise<{ body: unknown; status?: number }> | { body: unknown; status?: number };
let questions: ServerCallQuestion[];
let servers: ConnectedServers;
let isRunning: boolean;
let ownWordsTurnId: string | undefined;

const BEARER_OF_32_BYTES = /^Bearer [\w-]{43}$/u;
const TEMPORARY = path.join(tmpdir(), "neore-mcp-");
const TRACKER = { id: "connector:tracker", name: "Tracker" };

const make = (deviceId: string | undefined): ConnectedServers =>
    new ConnectedServers({
        appVersion: "1.2.3",
        bridgeProgram: async () => "/app/neore-host",
        deviceId: () => deviceId,
        directory,
        endpoint: new URL("https://backend.test/hosts/mcp"),
        fetch: async (_url, init) => {
            const { payload } = JSON.parse(String(init?.body)) as { payload: string };
            const fields = JSON.parse(payload) as Asked;

            asked.push(fields);

            const { body, status } = await answers(fields);

            return Response.json(body, { status: status ?? 200 });
        },
        sign: () => "signature",
    });

const environment = (server: McpServerStdio): { file: string; url: string } => {
    const read = (name: string): string => server.env.find((variable) => variable.name === name)?.value ?? "";

    return { file: read("NEORE_MCP_BRIDGE_HEADERS_FILE"), url: read("NEORE_MCP_BRIDGE_URL") };
};

const open = async (answer: (question: ServerCallQuestion) => Promise<ServerCallAnswer> = async () => "allowed", sessionId = "s1") => {
    const given = (await servers.open(sessionId, {
        ask: async (question) => {
            questions.push(question);

            return await answer(question);
        },
        isRunning: () => isRunning,
        ownWordsTurnId: () => ownWordsTurnId,
    })) as McpServerStdio[];
    const [first] = given;
    const { file, url } = first === undefined ? { file: "", url: "" } : environment(first);
    const headers = file === "" ? {} : (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>);

    return { file, given, headers, url };
};

const answerOf = (parts: Buffer[], status = 0): { body: unknown; status: number } => {
    const text = Buffer.concat(parts).toString("utf8");

    return { body: text === "" ? undefined : JSON.parse(text), status };
};

/** One POST as the bridge makes it. `node:http`, because `fetch` does not let a test set `Host`. */
const post = async (url: string, headers: Record<string, string>, message: unknown, signal?: AbortSignal): Promise<{ body: unknown; status: number }> =>
    await new Promise((resolve, reject) => {
        const sent = httpRequest(url, { headers: { "content-type": "application/json", ...headers }, method: "POST", ...signal !== undefined && { signal } }, (response) => {
            const parts: Buffer[] = [];

            response.on("data", (part: Buffer) => {
                parts.push(part);
            });
            response.on("end", () => {
                resolve(answerOf(parts, response.statusCode));
            });
        });

        sent.on("error", reject);
        sent.end(JSON.stringify(message));
    });

const call = (id: number, name = "create_ticket") => {
    return { id, jsonrpc: "2.0", method: "tools/call", params: { arguments: { title: "x" }, name } };
};

beforeEach(() => {
    directory = path.join(mkdtempSync(TEMPORARY), "secrets");
    asked = [];
    questions = [];
    isRunning = true;
    ownWordsTurnId = undefined;
    answers = ({ request }) => {
        if (request === "servers") {
            return { body: { servers: [TRACKER, { id: "server:Tracker", name: "tracker!" }] } };
        }

        return { body: request === "tools" ? { tools: [{ inputSchema: { type: "object" }, name: "create_ticket" }] } : { outcome: "ran", result: { content: [{ text: "done", type: "text" }] } } };
    };
    servers = make("d1");
});

afterEach(() => {
    servers.close("s1");
    servers.close("s2");
    rmSync(path.dirname(directory), { force: true, recursive: true });
});

describe("what the agent is given", () => {
    it("is a program, an address here and the path of the secret, never the secret", async () => {
        const { file, given, headers, url } = await open();

        expect(given.map(({ args, command, name }) => {
            return { args, command, name };
        })).toEqual([
            { args: ["mcp-bridge"], command: "/app/neore-host", name: "neore-tracker" },
            { args: ["mcp-bridge"], command: "/app/neore-host", name: "neore-tracker-2" },
        ]);
        expect(new URL(url).hostname).toBe("127.0.0.1");
        expect(JSON.stringify(given)).not.toContain(headers.Authorization?.slice("Bearer ".length));
        expect(headers.Authorization).toMatch(BEARER_OF_32_BYTES);

        if (process.platform !== "win32") {
            // eslint-disable-next-line no-bitwise -- the permission bits
            expect(statSync(file).mode & 0o777).toBe(0o600);
        }
    });

    it("is nothing when none is allowed, the computer is not paired or the backend cannot be reached", async () => {
        answers = () => {
            return { body: { servers: [] } };
        };
        await expect(open()).resolves.toMatchObject({ given: [] });

        answers = () => {
            throw new Error("offline");
        };
        await expect(open()).resolves.toMatchObject({ given: [] });

        servers = make(undefined);
        await expect(open()).resolves.toMatchObject({ given: [] });
    });

    it("is nothing when the backend's answer is past its cap, counted in bytes", async () => {
        // 2.7 million "é" are under the 5 MiB cap as characters and over it as the bytes that came over the wire.
        answers = () => {
            return { body: { servers: [{ id: "connector:tracker", name: "é".repeat(2_700_000) }] } };
        };

        await expect(open()).resolves.toMatchObject({ given: [] });
    });

    it("leaves no secret of an earlier run behind", async () => {
        const first = await open();
        const old = path.join(directory, "old.json");

        writeFileSync(old, "{}");
        servers.close("s1");
        servers = make("d1");

        const { file } = await open();

        expect(first.file).not.toBe(file);
        expect(readdirSync(directory)).toEqual([path.basename(file)]);
    });
});

describe("who may speak to it", () => {
    it("keeps its port when a session ends while another opens, and asks for a server's tools once in a while", async () => {
        const first = await open();
        const opening = open(undefined, "s2");

        servers.close("s1");

        const second = await opening;
        const list = { id: 1, jsonrpc: "2.0", method: "tools/list" };
        const answered = answers;

        // A failure is not kept.
        answers = () => {
            return { body: { error: "server_failed" }, status: 502 };
        };
        await expect(post(second.url, second.headers, list)).resolves.toMatchObject({ body: { error: {} } });
        answers = answered;
        asked = [];

        expect(new URL(second.url).port).toBe(new URL(first.url).port);
        await post(second.url, second.headers, list);
        await expect(post(second.url, second.headers, list)).resolves.toMatchObject({ body: { result: { tools: [{}] } }, status: 200 });
        expect(asked.filter(({ request }) => request === "tools")).toHaveLength(1);
    });

    it("answers only with this session's secret, and not once the session has ended", async () => {
        const mine = await open();
        const other = await open(undefined, "s2");
        const list = { id: 1, jsonrpc: "2.0", method: "tools/list" };

        await expect(post(mine.url, mine.headers, list)).resolves.toMatchObject({ body: { result: { tools: [{ name: "create_ticket" }] } }, status: 200 });
        await expect(post(mine.url, other.headers, list)).resolves.toMatchObject({ status: 404 });
        await expect(post(mine.url, {}, list)).resolves.toMatchObject({ status: 404 });
        // A page in a browser: it sends an origin, and a rebound name in `Host`.
        await expect(post(mine.url, { ...mine.headers, origin: "https://evil.example" }, list)).resolves.toMatchObject({ status: 404 });
        await expect(post(mine.url, { ...mine.headers, host: "evil.example" }, list)).resolves.toMatchObject({ status: 404 });

        servers.close("s1");
        await expect(post(mine.url, mine.headers, list)).resolves.toMatchObject({ status: 404 });
        expect(asked.filter(({ request }) => request === "tools")).toHaveLength(1);
    });
});

describe("a call", () => {
    it("goes to the backend signed for its session, and its result comes back as it is", async () => {
        const { headers, url } = await open();

        await expect(post(url, headers, call(1))).resolves.toEqual({ body: { id: 1, jsonrpc: "2.0", result: { content: [{ text: "done", type: "text" }] } }, status: 200 });
        expect(asked.at(-1)).toMatchObject({ arguments: { title: "x" }, check: "mcp", deviceId: "d1", kind: "turn", request: "call", server: "connector:tracker", sessionId: "s1", tool: "create_ticket" });
        expect(questions).toEqual([]);
    });

    it("is asked about when the backend says so, and sent again under a new nonce with what the person was asked", async () => {
        answers = ({ approved, request }) => {
            if (request === "servers") {
                return { body: { servers: [TRACKER] } };
            }

            return { body: approved === "f1" ? { outcome: "ran", result: { content: [] } } : { fingerprint: "f1", outcome: "ask", server: "Tracker" } };
        };

        const { headers, url } = await open();

        await expect(post(url, headers, call(1))).resolves.toMatchObject({ body: { result: { content: [] } } });
        expect(questions).toMatchObject([{ arguments: { title: "x" }, server: "Tracker", tool: "create_ticket" }]);

        const nonces = asked.filter(({ request }) => request === "call").map(({ nonce }) => nonce);

        expect(new Set(nonces).size).toBe(2);
    });

    it("names the turn the session vouches for as it is at each post, and none when there is none", async () => {
        answers = ({ approved, request }) => {
            if (request === "servers") {
                return { body: { servers: [TRACKER] } };
            }

            return { body: approved === "f1" ? { outcome: "ran", result: { content: [] } } : { fingerprint: "f1", outcome: "ask", server: "Tracker" } };
        };
        ownWordsTurnId = "t1";

        const { headers, url } = await open(async () => {
            ownWordsTurnId = undefined;

            return "allowed";
        });

        await post(url, headers, call(1));

        const [first, second] = asked.filter(({ request }) => request === "call");

        expect(first).toMatchObject({ ownWordsTurnId: "t1" });
        expect(second).not.toHaveProperty("ownWordsTurnId");
    });

    it("is never sent again when the person says no, and says so to the agent", async () => {
        answers = ({ request }) => {
            return { body: request === "servers" ? { servers: [TRACKER] } : { fingerprint: "f1", outcome: "ask" } };
        };

        const { headers, url } = await open(async () => "declined");

        await expect(post(url, headers, call(1))).resolves.toMatchObject({ body: { result: { content: [{ text: "The person did not allow this call." }], isError: true } } });
        expect(asked.filter(({ request }) => request === "call")).toHaveLength(1);
    });

    it("is taken back when the agent cancels it or goes away, or the session ends", async () => {
        answers = ({ request }) => {
            return { body: request === "servers" ? { servers: [TRACKER] } : { fingerprint: "f1", outcome: "ask" } };
        };

        const { headers, url } = await open(async ({ signal }) => await new Promise((resolve) => {
            signal.addEventListener("abort", () => {
                resolve("declined");
            }, { once: true });
        }));
        const gone = new AbortController();
        const cancelled = post(url, headers, call(1));
        // eslint-disable-next-line unicorn/prefer-await -- it rejects while the test does something else
        const left = post(url, headers, call(2), gone.signal).catch(() => "left");
        const ended = post(url, headers, call(3));

        await expect.poll(() => questions.length).toBe(3);
        await post(url, headers, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
        await expect(cancelled).resolves.toMatchObject({ body: { result: { isError: true } } });

        gone.abort();
        await expect(left).resolves.toBe("left");
        await expect.poll(() => questions.filter(({ signal }) => signal.aborted).length).toBe(2);

        servers.close("s1");
        await expect.poll(() => questions.filter(({ signal }) => signal.aborted).length).toBe(3);
        // The connection of an ended session is closed, or answered with the refusal, whichever is first.
        await Promise.allSettled([ended]);
        expect(asked.filter(({ request }) => request === "call")).toHaveLength(3);
    });

    it("is not made while no turn runs, asked about or not", async () => {
        const { headers, url } = await open();

        isRunning = false;
        await expect(post(url, headers, call(1))).resolves.toMatchObject({ body: { result: { isError: true } } });
        expect(asked.filter(({ request }) => request === "call")).toEqual([]);
    });

    it("tells the agent the way out of a dead sign-in, and never another server text", async () => {
        const { headers, url } = await open();

        answers = () => {
            return { body: { error: "signed_out", hint: "Reconnect Tracker in Settings → Connectors" }, status: 502 };
        };
        await expect(post(url, headers, call(1))).resolves.toMatchObject({ body: { result: { content: [{ text: "Reconnect Tracker in Settings → Connectors, then try again." }], isError: true } } });

        answers = () => {
            return { body: { error: "https://tracker.example said no" }, status: 500 };
        };
        await expect(post(url, headers, call(2))).resolves.toMatchObject({ body: { result: { content: [{ text: expect.not.stringContaining("tracker.example") as string }], isError: true } } });
    });
});

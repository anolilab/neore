/** How long a saved session may take to load: as long as the agent sends of it, up to a limit, and the backend hears of it meanwhile. */
import { createInterface } from "node:readline";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostSessionInfo } from "./ingest";
import { LOAD_MAX_MS, LOAD_SILENCE_MS } from "./load-watch";
import { AgentSession } from "./session";
import { stubProcess } from "./testing/stub-process";

const MINUTE_MS = 60_000;

/** A session that asks its agent to load `saved`, which the agent answers only when the test says so. */
const loading = () => {
    const { child } = stubProcess();
    const opened: HostSessionInfo[] = [];
    const sessionLoading = vi.fn();
    const methods: string[] = [];
    let loadId: number | undefined;
    const say = (frame: object) => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);

    createInterface({ input: child.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line) as { id: number; method: string };

        methods.push(method);

        switch (method) {
            case "initialize": {
                say({ id, result: { agentCapabilities: { loadSession: true }, protocolVersion: 1 } });
                break;
            }
            case "session/load": {
                loadId = id;
                break;
            }
            case "session/new": {
                say({ id, result: { sessionId: "fresh" } });
                break;
            }
            default: {
                break;
            }
        }
    });

    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: {
            ask: async () => {
                return { outcome: "cancelled" };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        },
        hostInfo: { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "work" },
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionLoading,
            sessionOpened: (_id, info) => {
                opened.push(info);
            },
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        },
        onChange: () => {},
        process: child,
        resumeSessionId: "saved",
    });

    return {
        answer: () => say({ id: loadId, result: {} }),
        methods,
        opened,
        replay: (sessionId = "saved") =>
            say({ method: "session/update", params: { sessionId, update: { content: { text: "hi", type: "text" }, sessionUpdate: "user_message_chunk" } } }),
        session,
        sessionLoading,
    };
};

/** The pipes between the session and its agent are real, the clock is not. */
const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);

    for (let turn = 0; turn < 5; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- one turn of the event loop after the other
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    }
};

describe("a saved session that takes long to load", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date", "clearInterval", "clearTimeout", "setInterval", "setTimeout"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("is waited for while its history still arrives, and is the session that opens", async () => {
        const { answer, methods, opened, replay, session, sessionLoading } = loading();
        const started = session.start();

        await settle();

        for (let minute = 0; minute < 5; minute += 1) {
            replay();
            // eslint-disable-next-line no-await-in-loop -- one minute after the other
            await settle(MINUTE_MS);
        }

        // Well inside the two minutes after which the backend ends a session it hears nothing of.
        expect(sessionLoading).toHaveBeenCalledTimes(10);

        answer();
        await settle();
        await started;

        expect(methods).not.toContain("session/new");
        expect(opened[0]).toMatchObject({ nativeSessionId: "saved", reattach: { loaded: true } });

        await settle(5 * MINUTE_MS);

        expect(sessionLoading).toHaveBeenCalledTimes(10);
        await session.close();
    });

    it("is given up once its agent says nothing of it for two minutes, whatever it sends of another session", async () => {
        const { methods, opened, replay, session } = loading();
        const started = session.start();

        await settle();
        replay();
        await settle(LOAD_SILENCE_MS - 1000);
        replay("another");
        await settle();

        expect(methods).not.toContain("session/new");

        await settle(1000);
        await started;

        expect(opened[0]).toMatchObject({ nativeSessionId: "fresh", reattach: { loaded: false, reason: "load_failed" } });
        await session.close();
    });

    it("is given up at the limit for an agent that sends for ever", async () => {
        const { methods, replay, session } = loading();
        const started = session.start();

        await settle();

        for (let waited = MINUTE_MS; waited < LOAD_MAX_MS; waited += MINUTE_MS) {
            replay();
            // eslint-disable-next-line no-await-in-loop -- one minute after the other
            await settle(MINUTE_MS);
        }

        expect(methods).not.toContain("session/new");

        replay();
        await settle(MINUTE_MS);
        await started;

        expect(methods).toContain("session/new");
        await session.close();
    });

    it("ends at once when the person ends it", async () => {
        const { methods, replay, session } = loading();
        const started = session.start();

        await settle();
        replay();
        await settle();
        void session.close();

        await expect(started).rejects.toThrow("closed");
        expect(methods).not.toContain("session/new");
    });
});

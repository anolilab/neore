/**
 * A server's coding agents end to end on this side of the connection: the real session manager, poster and remote-process
 * adapter, with a stand-in for the server that runs the scripted agent locally and delivers its bytes the way the core
 * delivers a real host's. What is checked is the plan's S7 line: a turn on a server streams into the thread through this
 * computer's ingest, signed as that server, and quitting stops the agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CONTEXT_CHANGED, LEFT_BEHIND } from "./early-sends";
import { declineGate } from "./permission";
import type { AgentProcess } from "./process";
import { spawnAgent } from "./process";
import { RemoteAgents } from "./remote-process";
import { RemovedDevices } from "./removed-devices";
import type { ServerAgentsOptions, ServerRecord } from "./servers";
import { ServerAgents } from "./servers";
import { Scratch } from "./testing/harness";

interface Post {
    deviceId: string;
    events: { kind: string; summary?: unknown }[];
    firstSeq?: number;
    sessionId: string;
    threadId?: string;
    turnId?: string;
}

let scratch: Scratch;
let started: { agentKey: string; deviceId: string; folder: string; handle: number }[];
let stopped: number[];
let posts: { post: Post; signature: string; url: string }[];
let signed: string[];
let children: Map<number, AgentProcess>;
/** Every `ServerAgents` a test set up, so the teardown can wait for what each still writes into the scratch folder. */
let created: ServerAgents[];
let records: ServerRecord[] | undefined;
/** The account has removed the server: every post is answered with the notice. */
let isRemoved: boolean;
/** The backend refuses to open a session: it stays on this computer. */
let isOpenRefused: boolean;
/** Set once the core has dropped a server: its secret is gone, so nothing can be signed for it any more. */
let secretGone: boolean;
/** What the core was asked to check on a server before an agent started there, in order with the starts. */
let events: string[];
/** The server's agent is Neore's own (the core's flag on its plan). */
let ownAgent: boolean;
/** Why the check of the server's host binary is refused, when it is. */
let checkRefusal: string | undefined;

/** What the server finds in the project that tells agents to run something. */
let projectFiles: string[] = [];
/** The name the server's agent gives itself. */
let agentName: string | undefined;

const SERVER = "srv-1";

const record = (): ServerRecord => {
    return {
        acpAgents: [{ args: [], command: "/opt/agent", envNames: [], firstParty: false, install: null, key: "fake", label: "Fake", program: null }],
        acpConsents: [{ agentKey: "fake", folderId: "f1", folderLabel: "work", folderPath: scratch.work }],
        acpTrustedProjects: [],
        deviceId: SERVER,
        name: "build-box",
    };
};

/** The stand-in backend: opens a thread for a session, then claims each turn's events in order. */
const backend = async (url: URL | string, init?: RequestInit): Promise<Response> => {
    const { payload, signature } = JSON.parse(String(init?.body)) as { payload: string; signature: string };
    const post = JSON.parse(payload) as Post;

    posts.push({ post, signature, url: String(url) });

    if (isRemoved) {
        return Response.json({ error: "device_removed", payload: "notice", signature: "signed as srv-1" }, { status: 401 });
    }

    if (isOpenRefused) {
        return Response.json({ error: "access_refused" }, { status: 403 });
    }

    if (post.threadId === undefined) {
        return Response.json({ ended: false, next: 0, threadId: "thread-1" });
    }

    return Response.json({ ended: false, next: (post.firstSeq ?? 0) + post.events.length });
};

const setup = (extra: Partial<ServerAgentsOptions> = {}): { remote: RemoteAgents; servers: ServerAgents } => {
    let remote!: RemoteAgents;
    const core = {
        hostAgentStart: (deviceId: string, handle: number, agentKey: string, folder: string): string => {
            started.push({ agentKey, deviceId, folder, handle });
            events.push("start");

            // The "server": the scripted agent, with its bytes handed back the way the core hands them.
            const child = spawnAgent(scratch.plan(agentName === undefined ? {} : { FAKE_AGENT_NAME: agentName }, folder), agentKey);

            children.set(handle, child);
            child.stdout.on("data", (chunk: Buffer) => remote.dispatch({ data: chunk.toString("base64"), handle, stream: "stdout", type: "hostAgent" }));
            const reportEnd = async (): Promise<void> => {
                const { code } = await child.exited;

                remote.dispatch({ code, error: null, handle, signal: null, type: "hostAgentEnded" });
            };

            reportEnd();

            return "{}";
        },
        hostAgentStop: (handle: number): void => {
            stopped.push(handle);
            children.get(handle)?.killNow();
        },
        hostAgentWrite: (handle: number, bytes: Buffer): void => {
            const child = children.get(handle);

            if (bytes.length === 0) {
                child?.stdin.end();
            } else {
                child?.stdin.write(bytes);
            }
        },
    };

    remote = new RemoteAgents(core);

    const servers = new ServerAgents({
        appVersion: "9.9.9",
        backendOrigin: () => new URL("https://backend.example/"),
        contextAllowed: () => true,
        core: {
            acpHostSpawnPlan: (deviceId, agentKey, folder) => {
                if (deviceId !== SERVER || agentKey !== "fake" || folder !== scratch.work) {
                    throw new Error("not approved");
                }

                return JSON.stringify({ ...scratch.plan({}, folder), firstParty: ownAgent });
            },
            hostAgentCheckAsync: async () => {
                events.push("check");

                // A fake ssh runner: the real one asks nobody, so a server that needs a passphrase and has no shared connection is refused.
                if (checkRefusal !== undefined) {
                    throw new Error(checkRefusal);
                }

                return "";
            },
            hostProjectSettings: async (deviceId, folderId) => {
                if (deviceId !== SERVER || folderId !== "f1") {
                    throw new Error("that folder is not approved");
                }

                return JSON.stringify(projectFiles);
            },
            removalNoticeHolds: (deviceId, payload, signature) => deviceId === SERVER && payload === "notice" && signature === "signed as srv-1",
            signTurn: (payload) => {
                if (secretGone) {
                    throw new Error("that server is not paired with this computer");
                }

                signed.push(payload);

                return `signed-as:${(JSON.parse(payload) as { deviceId: string }).deviceId}`;
            },
        },
        fetch: backend as typeof fetch,
        finished: () => {},
        gate: declineGate,
        isComputerRemoved: () => false,
        onChange: () => {},
        remote,
        removed: new RemovedDevices(`${scratch.dir}/removed.json`, () => {}),
        servers: () => records ?? [record()],
        userData: scratch.dir,
        ...extra,
    });

    created.push(servers);

    return { remote, servers };
};

beforeEach(() => {
    scratch = new Scratch();
    started = [];
    stopped = [];
    projectFiles = [];
    agentName = undefined;
    posts = [];
    signed = [];
    children = new Map();
    created = [];
    records = undefined;
    isOpenRefused = false;
    isRemoved = false;
    secretGone = false;
    events = [];
    ownAgent = false;
    checkRefusal = undefined;
});

afterEach(async () => {
    try {
        for (const child of children.values()) {
            child.killNow();
        }

        await Promise.all(Array.from(children.values(), async (child) => await child.exited));

        // Each server's running turns are written to a file under the scratch folder, and a write recreates the folder.
        // `stop()` cancels the state flushes still queued; the writes already under way are awaited before the removal.
        for (const servers of created) {
            servers.stop();
        }

        await Promise.all(created.map(async (servers) => await servers.persisted()));
    } finally {
        scratch.dispose();
    }
});

describe("Neore's own agent on a server", () => {
    it("has its host binary checked before it is started, and another agent is not checked", async () => {
        ownAgent = true;

        const { servers } = setup();

        await servers.get(SERVER).acp.startSession("fake", "Neore on build-box", scratch.work, { folderId: "f1", sessionId: "session-own", threadId: "thread-own" });
        expect(events).toEqual(["check", "start"]);

        events = [];
        ownAgent = false;
        await servers.get(SERVER).acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-other", threadId: "thread-other" });
        expect(events).toEqual(["start"]);
    });

    it("is refused with the check's plain message, and nothing starts, when the server cannot be checked without asking", async () => {
        ownAgent = true;
        checkRefusal = "Neore's own coding agent is not started on build-box: its host software could not be checked without asking you";

        const { servers } = setup();
        const refused = servers.get(SERVER).acp.startSession("fake", "Neore on build-box", scratch.work, { folderId: "f1", sessionId: "session-own", threadId: "thread-own" });

        await expect(refused).rejects.toThrow("could not be checked without asking you");
        expect(events).toEqual(["check"]);
        expect(started).toEqual([]);
    });
});

describe("coding agents on a server", () => {
    it("start their own program again only in a project that is trusted, or has nothing to trust", async () => {
        agentName = "@agentclientprotocol/claude-agent-acp";

        const { servers } = setup();
        const { acp, early } = servers.get(SERVER);
        const sessionId = await acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });
        const ends = () => posts.flatMap(({ post }) => post.events).filter((event) => event.kind === "turn_end");
        const send = async (turnId: string, asWritten: boolean, keepStanding = false, holdToAsking = false): Promise<void> => {
            const before = ends().length;

            early.submit({ asWritten, holdToAsking, keepStanding, sessionId, text: "hello", turnId }, { callId: turnId, expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-1" });
            await expect.poll(() => ends().length, { timeout: 8000 }).toBe(before + 1);
        };

        projectFiles = [".mcp.json"];
        await send("turn-1", true);

        expect(ends()[0]).toMatchObject({ error: expect.stringContaining("not trusted yet"), reason: "failed" });
        expect(JSON.stringify(ends()[0])).not.toContain(".mcp.json");
        expect(scratch.methods()).not.toContain("session/resume");
        expect(scratch.methods()).not.toContain("session/prompt");

        records = [{ ...record(), acpTrustedProjects: ["f1"] }];
        await send("turn-2", true);
        expect(scratch.methods().filter((method) => method === "session/resume")).toHaveLength(1);

        // "Continue" starts nothing again, so there is nothing to ask.
        records = undefined;
        await send("turn-kept", false, true);
        expect(ends().at(-1)).toMatchObject({ reason: "finished" });
        expect(scratch.methods().filter((method) => method === "session/resume")).toHaveLength(1);

        projectFiles = [];
        await send("turn-3", false);
        expect(scratch.methods().filter((method) => method === "session/resume")).toHaveLength(2);

        // The chat can have begun elsewhere with what nobody typed: this agent says no mode, so nobody knows that it asks.
        await send("turn-held", true, false, true);
        expect(ends().at(-1)).toMatchObject({ error: expect.stringContaining("does not go on with work"), reason: "failed" });
    });

    it("runs the turn through the server's host and posts it to the ingest signed as that server", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });

        runtime.acp.send(sessionId, "hello", { origin: undefined, turnId: "turn-1" });

        await expect.poll(() => posts.some(({ post }) => post.events.some((event) => event.kind === "turn_end")), { timeout: 8000 }).toBe(true);

        // The agent was started by the host of the server, for the approved pair, not as a process of this computer.
        expect(started).toEqual([{ agentKey: "fake", deviceId: SERVER, folder: scratch.work, handle: 1 }]);
        expect(scratch.violations()).toEqual([]);

        // Every post names the server and carries a signature made for it; the paths are the ingest's.
        expect(posts.length).toBeGreaterThan(1);

        for (const { post, signature, url } of posts) {
            expect(post.deviceId).toBe(SERVER);
            expect(signature).toBe(`signed-as:${SERVER}`);
            expect(url).toBe("https://backend.example/hosts/ingest");
        }

        expect(signed).toHaveLength(posts.length);

        const turnEnd = posts.flatMap(({ post }) => post.events).find((event) => event.kind === "turn_end");

        // The folder is on the server: nothing of this computer's disk is read for what the turn changed.
        expect(turnEnd?.summary).toBeUndefined();
    });

    /** The `params` of each `session/prompt` the agent on the server received, whole. */
    const promptsReceived = (): { prompt: { text: string; type: string }[] }[] =>
        scratch.log().flatMap(({ received }) => (received?.method === "session/prompt" ? [received.params as { prompt: { text: string; type: string }[] }] : []));

    it("hands a server's agent the guidance as a block of its own in front of the typed text, and posts the typed text alone", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });

        // The send command's path: the server's own early sends, not the manager.
        expect(runtime.early.submit({ context: "GUIDANCE-TEXT", sessionId, text: "hello", turnId: "turn-1" }, { callId: "c1", expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-1" })).toBe(
            "accepted",
        );
        await expect.poll(() => posts.some(({ post }) => post.events.some((event) => event.kind === "turn_end")), { timeout: 8000 }).toBe(true);

        const [request] = promptsReceived();

        expect(request?.prompt).toHaveLength(2);
        expect(request?.prompt[0]?.text).toContain("GUIDANCE-TEXT");
        expect(request?.prompt[1]).toEqual({ text: "hello", type: "text" });
        // What the backend is told about the turn holds the typed text and nothing of the guidance.
        expect(JSON.stringify(posts)).toContain("hello");
        expect(JSON.stringify(posts)).not.toContain("GUIDANCE-TEXT");
        expect(scratch.violations()).toEqual([]);
    });

    it("hands a server's agent nothing an API key sent, should such a message ever come this far", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });
        const key = { callId: "c1", kind: "api_key" as const, name: "CI", startsChat: false, switchId: "on-1" };

        expect(() => runtime.early.submit({ sessionId, text: "hello", turnId: "turn-1" }, { callId: "c1", expiresAt: Date.now() + 60_000, origin: key, threadId: "thread-1" })).toThrow(
            "key_starts_not_here",
        );
        expect(() => runtime.early.submit({ sessionId, text: "hello", turnId: "turn-2" }, { callId: "c2", expiresAt: Date.now() + 60_000, origin: { ...key, kind: "unattended" }, threadId: "thread-1" })).toThrow(
            "unattended_not_here",
        );
        expect(promptsReceived()).toEqual([]);
    });

    it("takes a guidance block of the largest size down the connection whole, and a send without one stays a single block", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });
        const largest = `${"rule line\n".repeat(6553)}${"x".repeat(64 * 1024 - 65_530)}`;

        expect(Buffer.byteLength(largest)).toBe(64 * 1024);
        runtime.early.submit({ context: largest, sessionId, text: "hello", turnId: "turn-1" }, { callId: "c1", expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-1" });
        await expect.poll(() => posts.filter(({ post }) => post.events.some((event) => event.kind === "turn_end")).length, { timeout: 8000 }).toBe(1);
        runtime.early.submit({ sessionId, text: "hello", turnId: "turn-2" }, { callId: "c2", expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-1" });
        await expect.poll(() => posts.filter(({ post }) => post.events.some((event) => event.kind === "turn_end")).length, { timeout: 8000 }).toBe(2);

        const [guided, plain] = promptsReceived();

        expect(guided?.prompt[0]?.text).toContain(largest);
        expect(guided?.prompt[1]?.text).toBe("hello");
        expect(plain?.prompt).toEqual([{ text: "hello", type: "text" }]);
        expect(scratch.violations()).toEqual([]);
    });

    it("builds a runtime only for a server this computer speaks for, and spawns nothing for any other", async () => {
        const { servers } = setup();

        expect(() => servers.get("someone-else")).toThrow("not paired");
        expect(servers.isServer(SERVER)).toBe(true);
        expect(servers.isServer("someone-else")).toBe(false);
        // A pair the core does not approve is refused before a process is started.
        await expect(servers.get(SERVER).acp.startSession("fake", "Fake", "/not/approved")).rejects.toThrow("not approved");
        expect(started).toEqual([]);
    });

    it("stops a server's agents once the account removed the server, and starts none there", async () => {
        const onRemoved = vi.fn();
        const { servers } = setup({ onRemoved });
        const runtime = servers.get(SERVER);

        // One session, and idle: its only word with the backend is the question of the minute.
        await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-2", threadId: "thread-2" });
        await expect.poll(() => runtime.poster.busy).toBe(false);
        isRemoved = true;
        await runtime.poster.checkSessions();

        await expect.poll(() => runtime.acp.summaries()[0]?.status, { timeout: 8000 }).toBe("ended");
        expect(onRemoved).toHaveBeenCalledOnce();
        expect(servers.isRemoved(SERVER)).toBe(true);
        await expect(runtime.acp.startSession("fake", "Fake on build-box", scratch.work)).rejects.toThrow("removed from your account");

        // Removing it here too, when that fails, does not let an agent start there again.
        vi.spyOn(runtime.acp, "closeUnapproved").mockRejectedValueOnce(new Error("close failed"));
        await expect(servers.remove(SERVER)).rejects.toThrow("close failed");
        await expect(servers.get(SERVER).acp.startSession("fake", "Fake on build-box", scratch.work)).rejects.toThrow("removed from your account");

        // Nor does a restart, before anything reached the backend.
        const again = setup().servers;

        expect(again.isRemoved(SERVER)).toBe(true);
        await expect(again.get(SERVER).acp.startSession("fake", "Fake on build-box", scratch.work)).rejects.toThrow("removed from your account");
    });

    it("stops the agents of a removed server whose only session the backend had refused to open", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);

        isOpenRefused = true;
        await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-2", threadId: "thread-2" });
        await expect.poll(() => posts.length).toBeGreaterThan(0);
        isRemoved = true;

        // The answer to the open is taken a moment after it was given; until then the session is not a local one.
        await expect
            .poll(async () => {
                await runtime.poster.checkSessions();

                return runtime.acp.summaries()[0]?.status;
            }, { timeout: 8000 })
            .toBe("ended");
    });

    it("starts no agent on a server whose computer was removed, though nobody told the server itself", async () => {
        const { servers } = setup({ isComputerRemoved: () => true });

        expect(servers.isRemoved(SERVER)).toBe(true);
        await expect(servers.get(SERVER).acp.startSession("fake", "Fake on build-box", scratch.work)).rejects.toThrow("removed from your account");
    });

    it("stops the remote agent when the app quits", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);

        await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-2", threadId: "thread-2" });
        servers.killAll();

        expect(stopped).toEqual([1]);
        await expect.poll(() => runtime.acp.summaries()[0]?.status, { timeout: 8000 }).toBe("ended");
    });

    it("closes a session a quit left on a server, at the next start, and fails a message for it at once", async () => {
        const quitting = setup().servers;

        await quitting.get(SERVER).acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-2", threadId: "thread-2" });
        quitting.killAll();
        quitting.stop();
        // The agent's exit is seen after the quit: it is not a close on purpose.
        await expect.poll(() => quitting.get(SERVER).acp.summaries()[0]?.status, { timeout: 8000 }).toBe("ended");
        await quitting.persisted();

        const { servers } = setup();
        const read = await servers.readLeftovers();

        expect(() =>
            servers.get(SERVER).early.submit({ sessionId: "session-2", text: "go on", turnId: "t1" }, { callId: "c1", expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-2" }),
        ).toThrow(LEFT_BEHIND);

        posts = [];
        await servers.recover(read);
        await expect.poll(() => posts.length).toBe(1);

        expect(posts.map(({ post }) => post)).toEqual([expect.objectContaining({ close: true, deviceId: SERVER, reason: "app_stopped", sessionId: "session-2" })]);
    });

    it("ends what a previous run left running on a server, through that server's own poster", async () => {
        const { servers } = setup();
        const { writeFile } = await import("node:fs/promises");
        const path = await import("node:path");

        await writeFile(path.join(scratch.dir, `acp-host-turns-${SERVER}.json`), JSON.stringify({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "turn-9" }] }));
        await servers.recover(await servers.readLeftovers());

        await expect.poll(() => posts.length, { timeout: 8000 }).toBeGreaterThan(0);

        for (const { post } of posts) {
            expect(post.deviceId).toBe(SERVER);
        }
    });

    it("still ends a turn a restart cut off when a held message for the same server opened its channel first", async () => {
        const { servers } = setup();
        const { writeFile } = await import("node:fs/promises");
        const path = await import("node:path");

        await writeFile(path.join(scratch.dir, `acp-host-turns-${SERVER}.json`), JSON.stringify({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "turn-9" }] }));

        // Read before the replay, as the app does; the replay then opens a channel, which rewrites the file.
        const read = await servers.readLeftovers();

        servers.get(SERVER).poster.turnHeld("held", "turn-held", "hello", "thread-8");
        await servers.recover(read);

        // The turn the last run left is ended as interrupted, through this server's poster, though a channel opened first.
        await expect
            .poll(() => posts.some(({ post }) => post.turnId === "turn-9" && post.events.some((event) => event.kind === "turn_end" && (event as { reason?: string }).reason === "interrupted")), { timeout: 8000 })
            .toBe(true);

        for (const { post } of posts) {
            expect(post.deviceId).toBe(SERVER);
        }
    });

    it("ends the sessions a changed approval no longer covers, for each server", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);

        await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-3", threadId: "thread-3" });
        expect(runtime.acp.summaries()[0]?.status).not.toBe("ended");

        // The server's record still covers the pair: nothing is closed.
        await servers.reviewApprovals();
        expect(runtime.acp.summaries()[0]?.status).not.toBe("ended");

        // The core dropped the approvals (a variable that changes which program runs): the session ends.
        records = [{ ...record(), acpConsents: [] }];
        await servers.reviewApprovals();
        expect(runtime.acp.summaries()[0]?.status).toBe("ended");
    });

    it("ends a removed server's live turns through the normal end path before its secret is gone", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-4", threadId: "thread-4" });

        runtime.acp.send(sessionId, "tool", { origin: undefined, turnId: "turn-4" });
        await expect.poll(() => posts.some(({ post }) => post.turnId === "turn-4"), { timeout: 8000 }).toBe(true);
        expect(posts.some(({ post }) => post.events.some((event) => event.kind === "turn_end"))).toBe(false);

        // The app removes a server in this order: its sessions end first, then the core forgets the secret.
        await servers.remove(SERVER);
        secretGone = true;

        const ended = posts.filter(({ post }) => post.turnId === "turn-4").flatMap(({ post }) => post.events).filter((event) => event.kind === "turn_end");

        expect(ended).toHaveLength(1);
        expect(runtime.acp.summaries()[0]?.status).toBe("ended");
        // The runtime is gone with the server: a later command cannot conjure it again.
        expect(() => servers.get("someone-else")).toThrow("not paired");
    });

    it("takes a removed server's held guided message out of the command log, and fails its turn once, before the runtime is dropped", async () => {
        const finished = vi.fn<(callId: string, strict?: boolean) => void>();
        const settleRevocations = vi.fn(async () => {});
        const { servers } = setup({ finished, settleRevocations });
        const runtime = servers.get(SERVER);

        // A session nobody has heard of yet: the message waits for it, with its signed envelope as the only copy of the guidance.
        expect(runtime.early.submit({ context: "GUIDANCE-TEXT", sessionId: "not-open", text: "hello", turnId: "turn-held" }, { callId: "held-1", expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-1" })).toEqual({ held: true });
        expect(finished).not.toHaveBeenCalled();

        await servers.remove(SERVER);
        secretGone = true;

        expect(finished).toHaveBeenCalledExactlyOnceWith("held-1", true);
        expect(settleRevocations).toHaveBeenCalledOnce();

        const ended = posts.filter(({ post }) => post.turnId === "turn-held").flatMap(({ post }) => post.events).filter((event) => event.kind === "turn_end");

        expect(ended).toHaveLength(1);
        expect(JSON.stringify(posts)).not.toContain("GUIDANCE-TEXT");
    });

    it("fails a held guided message, once, when the server's consent changed while it waited, though guidance is on again", async () => {
        const finished = vi.fn<(callId: string, strict?: boolean) => void>();
        let epoch = 3;
        const guidanceEpoch = vi.fn((deviceId: string) => (deviceId === SERVER ? epoch : -1));
        const { servers } = setup({ finished, guidanceEpoch });
        const runtime = servers.get(SERVER);

        runtime.early.submit({ context: "GUIDANCE-TEXT", sessionId: "not-open", text: "hello", turnId: "turn-held" }, { callId: "held-3", expiresAt: Date.now() + 60_000, guidanceEpoch: 3, origin: undefined, threadId: "thread-1" });

        // The server was paired again (its epoch moved) before the session opened.
        epoch = 5;
        runtime.early.opened("not-open");

        const ended = (): { error?: string }[] =>
            posts.filter(({ post }) => post.turnId === "turn-held").flatMap(({ post }) => post.events as { error?: string; kind: string }[]).filter((event) => event.kind === "turn_end");

        await expect.poll(() => ended().length, { timeout: 8000 }).toBe(1);
        // Releasing the message asked for this server's own epoch, and no other's.
        expect(guidanceEpoch).toHaveBeenCalledWith(SERVER);
        expect(guidanceEpoch.mock.calls.every(([deviceId]) => deviceId === SERVER)).toBe(true);
        expect(ended()[0]?.error).toBe(CONTEXT_CHANGED);
        expect(finished).toHaveBeenCalledExactlyOnceWith("held-3", false);
        expect(JSON.stringify(posts)).not.toContain("GUIDANCE-TEXT");
    });

    it("keeps a server whose held guided message cannot be taken out of the command log, so a later removal can finish the job", async () => {
        let writable = false;
        const finished = vi.fn(async (_callId: string, _strict?: boolean) => {
            if (!writable) {
                throw new Error("the command log could not be written");
            }
        });
        const settleRevocations = vi.fn(async () => {
            if (!writable) {
                throw new Error("the command log could not be written");
            }
        });
        const { servers } = setup({ finished, settleRevocations });
        const runtime = servers.get(SERVER);

        runtime.early.submit({ context: "GUIDANCE-TEXT", sessionId: "not-open", text: "hello", turnId: "turn-held" }, { callId: "held-2", expiresAt: Date.now() + 60_000, origin: undefined, threadId: "thread-1" });

        await expect(servers.remove(SERVER)).rejects.toThrow("could not be written");
        // The server is still there, and starts are allowed again.
        expect(servers.get(SERVER)).toBe(runtime);

        writable = true;
        await servers.remove(SERVER);
        secretGone = true;

        expect(() => servers.get("someone-else")).toThrow("not paired");
    });

    it("refuses a turn on a server while its removal is under way, so no session outlives the runtime it is dropped with", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-5", threadId: "thread-5" });

        runtime.acp.send(sessionId, "tool", { origin: undefined, turnId: "turn-5" });
        await expect.poll(() => posts.some(({ post }) => post.turnId === "turn-5"), { timeout: 8000 }).toBe(true);

        const removal = servers.remove(SERVER);

        // Checked before the removal's first wait has finished: the runtime is still in the map, but no command may reach it.
        expect(() => servers.get(SERVER)).toThrow("being removed");
        await removal;
        secretGone = true;

        expect(runtime.acp.summaries()[0]?.status).toBe("ended");
    });

    it("refuses a start on a removed server's manager, so a start that held the runtime cannot spawn after the removal", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);

        await servers.remove(SERVER);
        secretGone = true;

        await expect(runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-6", threadId: "thread-6" })).rejects.toThrow(
            "being removed",
        );
    });

    it("keeps the runtime of a removal that fails, and lets the server start turns again", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);

        vi.spyOn(runtime.acp, "closeUnapproved").mockRejectedValueOnce(new Error("close failed"));

        await expect(servers.remove(SERVER)).rejects.toThrow("close failed");

        // Same runtime, same poster and turn file; a start is accepted again.
        expect(servers.get(SERVER)).toBe(runtime);
        await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-9", threadId: "thread-9" });
        servers.killAll();
    });

    it("keeps a server refused from the end of its removal until the core has forgotten it, and lifts the hold on every path", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const release = servers.hold([SERVER]);

        await servers.remove(SERVER);
        secretGone = true;

        // `remove` lifted its own guard and dropped the runtime: only the hold keeps a start from making a new one, and a record behind a delete.
        expect(() => servers.get(SERVER)).toThrow("being removed");
        expect(runtime.acp.summaries()).toHaveLength(0);

        release();

        expect(servers.get(SERVER)).not.toBe(runtime);
    });

    it("holds every paired server for an unpair, and only the ones named for a removal", () => {
        records = [record(), { ...record(), deviceId: "srv-2" }];

        const { servers } = setup();
        const releaseOne = servers.hold(["srv-2"]);

        expect(() => servers.get("srv-2")).toThrow("being removed");
        expect(servers.get(SERVER)).toBeDefined();
        releaseOne();

        const releaseAll = servers.hold();

        expect(() => servers.get(SERVER)).toThrow("being removed");
        expect(() => servers.get("srv-2")).toThrow("being removed");
        releaseAll();
        expect(servers.get("srv-2")).toBeDefined();
        servers.killAll();
    });

    it("tells which of its own agent's sessions are open on a server, with the id of each record", async () => {
        ownAgent = true;

        const listed: [string, string][] = [];
        const { servers } = setup({
            onSavedSession: (deviceId, id) => {
                listed.push([deviceId, id]);
            },
        });
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-8", threadId: "thread-8" });

        expect(listed).toEqual([[SERVER, runtime.acp.savedRecordOf(sessionId)]]);
        servers.killAll();
    });

    it("joins an overlapping removal of the same server, so one removal runs and its live turn ends once", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const sessionId = await runtime.acp.startSession("fake", "Fake on build-box", scratch.work, { folderId: "f1", sessionId: "session-7", threadId: "thread-7" });

        runtime.acp.send(sessionId, "tool", { origin: undefined, turnId: "turn-7" });
        await expect.poll(() => posts.some(({ post }) => post.turnId === "turn-7"), { timeout: 8000 }).toBe(true);

        const first = servers.remove(SERVER);
        const second = servers.remove(SERVER);

        expect(second).toBe(first);

        await Promise.all([first, second]);
        secretGone = true;

        const ended = posts.filter(({ post }) => post.turnId === "turn-7").flatMap(({ post }) => post.events).filter((event) => event.kind === "turn_end");

        expect(ended).toHaveLength(1);
        expect(runtime.acp.summaries()[0]?.status).toBe("ended");
    });

    it("hands a held turn's end the poster of a server being removed, and the server's own poster otherwise", async () => {
        const { servers } = setup();
        const runtime = servers.get(SERVER);
        const removal = servers.remove(SERVER);

        expect(servers.posterForEnd(SERVER)).toBe(runtime.poster);
        expect(() => servers.posterForEnd("someone-else")).toThrow("not paired");

        await removal;
        secretGone = true;

        // Once the removal is over, the server is paired again only as a runtime that a later command builds.
        expect(servers.posterForEnd(SERVER)).not.toBe(runtime.poster);
    });
});

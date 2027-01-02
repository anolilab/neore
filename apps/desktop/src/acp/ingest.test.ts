/**
 * The poster against a stand-in backend that claims events by `(turnId, seq)` as the real ingest does: batching
 * at 250 ms, a retry that carries the same batch, a 409 that is answered by resending, the keepalive, and a turn
 * a restart cut off ending as `interrupted` at the position the backend names.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as realTick } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CheckpointEvent } from "./checkpoints/types";
import type { HostEvent, PosterOptions } from "./ingest";
import { HostPoster, KEEPALIVE_MS, MAX_STATE_ATTEMPTS, newerPending, POST_INTERVAL_MS } from "./ingest";
import { RemovedDevices } from "./removed-devices";

interface Post {
    carriesHandoff?: boolean;
    check?: boolean;
    close?: boolean;
    deviceId: string;
    events: HostEvent[];
    firstSeq?: number;
    issuedAt: number;
    ownTurn?: boolean;
    sessionId: string;
    threadId?: string;
    turnId?: string;
    typed?: boolean;
}

/** What the real ingest does with a turn post, in the same words (`backend/lunora/acp/ingest.ts`). */
class FakeBackend {
    public readonly chunks = new Map<string, HostEvent[]>();

    /** Each body's size in UTF-8 bytes, as the backend's cap counts it. */
    public readonly bodyBytes: number[] = [];

    public readonly posts: { at: number; post: Post; signature: string }[] = [];

    public ended = new Set<string>();

    /** The `redirect` mode of every request, as `fetch` was called with it. */
    public readonly redirects: (RequestRedirect | undefined)[] = [];

    public failNext: ("network" | number)[] = [];

    public respond: ((post: Post) => Response | undefined) | undefined;

    /** Holds a post's answer back until the promise it returns settles, so a test can stall one session's request. */
    public gate: ((post: Post) => Promise<void> | undefined) | undefined;

    public readonly fetch = async (_url: URL | string, init?: RequestInit): Promise<Response> => {
        const { payload, signature } = JSON.parse(String(init?.body)) as { payload: string; signature: string };
        const post = JSON.parse(payload) as Post;

        this.posts.push({ at: clock, post, signature });
        this.redirects.push(init?.redirect);
        this.bodyBytes.push(Buffer.byteLength(String(init?.body)));

        const failure = this.failNext.shift();

        if (failure === "network") {
            throw new Error("socket hang up");
        }

        if (typeof failure === "number") {
            return Response.json({ error: "x" }, { status: failure });
        }

        await this.gate?.(post);

        const custom = this.respond?.(post);

        if (custom !== undefined) {
            return custom;
        }

        // A close always answers that the session is over, also for one the backend does not know.
        if (post.close === true) {
            return Response.json({ ended: true, next: 0 });
        }

        if (post.threadId === undefined) {
            return Response.json({ ended: false, next: 0, threadId: "thread-1" });
        }

        const key = post.turnId ?? "";
        const stored = this.chunks.get(key) ?? [];

        if (this.ended.has(key)) {
            return Response.json({ ended: true, next: stored.length });
        }

        const first = post.firstSeq ?? 0;

        if (first > stored.length) {
            return Response.json({ error: "gap", next: stored.length }, { status: 409 });
        }

        stored.push(...post.events.slice(stored.length - first));
        this.chunks.set(key, stored);

        if (post.events.some((event) => event.kind === "turn_end")) {
            this.ended.add(key);
        }

        return Response.json({ ended: false, next: stored.length });
    };

    public texts(turnId: string): string {
        return (this.chunks.get(turnId) ?? []).map((event) => "text" in event && event.kind === "text" ? event.text : "").join("");
    }
}

let scratch: string;
let backend: FakeBackend;
let paired: string | undefined;
let clock: number;
let logs: string[];

const hosts: HostPoster[] = [];

const cancelled: string[][] = [];

/** The sessions the poster ended because the backend said their chat is gone. */
const over: string[] = [];

const poster = (media?: PosterOptions["media"], fetcher: typeof fetch = backend.fetch as typeof fetch, removal?: PosterOptions["removal"]) => {
    const host = new HostPoster({
        ...removal && { removal },
        cancelTurn: (sessionId, turnId) => {
            cancelled.push([sessionId, turnId]);
        },
        deviceId: () => paired,
        endpoint: new URL("https://backend.test/hosts/ingest"),
        fetch: fetcher,
        log: (message) => {
            logs.push(message);
        },
        ...media && { media },
        now: () => clock,
        random: () => 0.5,
        sessionOver: async (sessionId) => {
            over.push(sessionId);
        },
        sign: (payload) => `sig:${String(payload.length)}`,
        stateFile: path.join(scratch, "acp-host-turns.json"),
    });

    hosts.push(host);

    return host;
};

const SIGNED = /^sig:/u;

const INFO = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };

/** What the running-turns file holds. */
const runningTurns = async (): Promise<unknown> => JSON.parse(await readFile(path.join(scratch, "acp-host-turns.json"), "utf8"));

/** Lets the posts, timers and file writes a step started run to the end. */
const settle = async (ms = 0): Promise<void> => {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
    await vi.advanceTimersByTimeAsync(0);
};

/** Like `settle`, but the clock moves in steps the retries can see, so a streak has a length in time. */
const settleInSteps = async (ms: number, step = 5000): Promise<void> => {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
        // eslint-disable-next-line no-await-in-loop -- each step must run before the next moves the clock
        await settle(step);
    }
};

const open = async (host: HostPoster, sessionId = "s1") => {
    host.sessionOpened(sessionId, INFO);
    await settle();
};

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scratch = await mkdtemp(path.join(tmpdir(), "neore-acp-ingest-"));
    backend = new FakeBackend();
    cancelled.length = 0;
    over.length = 0;
    paired = "dev1";
    clock = 1_000_000;
    logs = [];
});

afterEach(async () => {
    const running = [...hosts];

    hosts.length = 0;

    for (const host of running) {
        host.stop();
    }

    await Promise.all(running.map(async (host) => await host.persisted()));

    vi.useRealTimers();
    await rm(scratch, { force: true, recursive: true });
});

describe("a turn's files", () => {
    const UPLOAD_ID = "abcdefghijklmnopqrstu";
    const PNG = { bytes: new Uint8Array([0x89, 0x50, 0x4E, 0x47, 1]), kind: "image", mime: "image/png", name: "chart.png", size: 5, status: "read" };

    /** The backend for a poster that also uploads: ingest posts go to the stand-in, upload requests are accepted. */
    const withUploads = () => {
        const uploads: string[] = [];
        const fetcher = async (url: URL | string, init?: RequestInit): Promise<Response> => {
            if (String(url).includes("/hosts/uploads")) {
                uploads.push(String(init?.method));

                return init?.method === "POST"
                    ? new Response(null, { headers: { Location: `/hosts/uploads/${UPLOAD_ID}` }, status: 201 })
                    : new Response(null, { status: 204 });
            }

            return await backend.fetch(url, init);
        };

        return { fetcher: fetcher as typeof fetch, uploads };
    };

    const media = (read: (reference: string) => Promise<unknown>): NonNullable<PosterOptions["media"]> => {
        return {
            endpoint: new URL("https://backend.test/hosts/uploads"),
            read: async (_agent, _folder, reference) => (await read(reference)) as never,
            sign: () => "sig",
        };
    };

    it("posts a file's event before the end of the turn, and the end last", async () => {
        const { fetcher, uploads } = withUploads();
        const read = vi.fn(async () => PNG);
        const host = poster(media(read), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "draw");
        host.text("s1", "t1", "Here: ![c](out/chart.png)");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS);

        expect(read).toHaveBeenCalledExactlyOnceWith("out/chart.png");
        expect(uploads).toEqual(["POST", "PATCH"]);

        const kinds = (backend.chunks.get("t1") ?? []).map((event) => event.kind);

        expect(kinds.slice(-2)).toEqual(["media", "turn_end"]);
        expect(backend.chunks.get("t1")?.at(-2)).toEqual({
            contentType: "image/png",
            kind: "media",
            name: "chart.png",
            reference: "out/chart.png",
            size: 5,
            uploadId: UPLOAD_ID,
        });
    });

    it("sends the files one to a post, each with its own seq", async () => {
        const { fetcher } = withUploads();
        const host = poster(
            media(async () => PNG),
            fetcher,
        );

        await open(host);
        host.turnStarted("s1", "t1", "draw");
        host.text("s1", "t1", "![a](a.png) ![b](b.png)");
        host.turnEnded("s1", "t1", "end_turn");

        for (let step = 0; step < 4; step += 1) {
            // eslint-disable-next-line no-await-in-loop -- each tick must run before the next is armed
            await settle(POST_INTERVAL_MS);
        }

        const withFiles = backend.posts.filter(({ post }) => post.turnId === "t1" && post.events.some((event) => event.kind === "media"));

        expect(withFiles).toHaveLength(2);
        expect(withFiles.map(({ post }) => post.events.filter((event) => event.kind === "media").length)).toEqual([1, 1]);
        expect(new Set(withFiles.map(({ post }) => post.firstSeq)).size).toBe(2);
        expect((backend.chunks.get("t1") ?? []).filter((event) => event.kind === "media")).toHaveLength(2);
        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished" });
    });

    it("ends a turn with no image reference at once, without reading anything", async () => {
        const { fetcher, uploads } = withUploads();
        const read = vi.fn(async () => PNG);
        const host = poster(media(read), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "See [the file](notes.md)");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);

        expect(read).not.toHaveBeenCalled();
        expect(uploads).toEqual([]);
        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished" });
    });

    it("posts nothing for a reference the core refuses, and still ends the turn", async () => {
        const { fetcher, uploads } = withUploads();
        const host = poster(
            media(async () => { return { kind: "", mime: "", name: "", size: 0, status: "refused" }; }),
            fetcher,
        );

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "![a](../secret.png)");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS);

        expect(uploads).toEqual([]);
        expect((backend.chunks.get("t1") ?? []).map((event) => event.kind)).toEqual(["turn_start", "text", "turn_end"]);
    });

    it("reads nothing for a turn that failed", async () => {
        const { fetcher } = withUploads();
        const read = vi.fn(async () => PNG);
        const host = poster(media(read), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "![a](a.png)");
        host.turnEnded("s1", "t1", "failed", "boom");
        await settle(POST_INTERVAL_MS);

        expect(read).not.toHaveBeenCalled();
        expect(backend.chunks.get("t1")?.at(-1)).toMatchObject({ kind: "turn_end", reason: "failed" });
    });

    it.each([
        ["refusal", "", { reason: "finished", stop: "refusal" }],
        ["refusal", "![a](a.png)", { reason: "finished", stop: "refusal" }],
        ["max_tokens", "", { reason: "failed", stop: "max_tokens" }],
        ["max_turn_requests", "", { reason: "failed", stop: "max_turn_requests" }],
        ["end_turn", "", { reason: "finished" }],
    ] as const)("tells the backend the stop reason of a turn that ended with %s after the text '%s'", async (reason, text, end) => {
        const { fetcher } = withUploads();
        const host = poster(media(async () => PNG), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", text);
        host.turnEnded("s1", "t1", reason);
        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toStrictEqual({ kind: "turn_end", ...end });
    });

    it.each([
        ["end_turn", "finished"],
        ["failed", "failed"],
        ["cancelled", "cancelled"],
    ] as const)("sends with the end of a turn that ended %s how long the agent had it", async (reason, sent) => {
        const { fetcher } = withUploads();
        const host = poster(media(async () => PNG), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.turnEnded("s1", "t1", reason, undefined, { durationMs: 61_000 });
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toStrictEqual({ durationMs: 61_000, kind: "turn_end", reason: sent });
    });

    it.each([
        [true, "whole"],
        [false, "lost"],
    ])("says with the turn's end whether all its helpers sent was posted: %s", async (isWhole, helperEvents) => {
        const { fetcher } = withUploads();
        const host = poster(media(async () => PNG), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.childrenClosed("s1", "t1", isWhole);
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toStrictEqual({ helperEvents, kind: "turn_end", reason: "finished" });
    });

    it("tells the backend why a prompt nobody typed was refused, and the mode to choose as a field of its own", async () => {
        const { fetcher } = withUploads();
        const host = poster(media(async () => PNG), fetcher);

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.turnEnded("s1", "t1", "failed", "no", { askingMode: "Manual", neverSent: true, originRefusal: "agent_mode" });
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toStrictEqual({ askingMode: "Manual", error: "no", kind: "turn_end", reason: "failed", stop: "agent_mode" });
    });

    it("ends the turn even when reading throws", async () => {
        const { fetcher } = withUploads();
        const host = poster(
            media(async () => {
                throw new Error("boom");
            }),
            fetcher,
        );

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "![a](a.png)");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished" });
    });
});

describe("output dropped while the backend is out of reach", () => {
    it.each([
        ["the agent's answer", "text", { error: expect.stringContaining("was lost") as string }],
        ["only its thinking", "thought", {}],
    ] as const)("ends the turn and says what was lost of %s", async (_case, kind, told) => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        // More than a channel keeps, before anything could be posted.
        host.thought("s1", "t1", "x".repeat(4_100_000));
        host[kind]("s1", "t1", "The answer.");
        host.turnEnded("s1", "t1", "end_turn");

        for (let step = 0; step < 100 && backend.chunks.get("t1")?.at(-1)?.kind !== "turn_end"; step += 1) {
            // eslint-disable-next-line no-await-in-loop -- each tick must run before the next is armed
            await settle(POST_INTERVAL_MS);
        }

        expect(backend.chunks.get("t1")?.at(-1)).toStrictEqual({ dropped: true, kind: "turn_end", reason: "finished", ...told });
        expect(backend.texts("t1")).toBe("");
    });

    it.each([
        ["lost", true],
        ["whole", false],
    ] as const)("says a turn's helper output is %s when some of what was dropped was a helper's: %s", async (helperEvents, isHelpers) => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.thought("s1", "t1", "x".repeat(4_100_000));

        if (isHelpers) {
            host.child("s1", "t1", "task1", { kind: "text", text: "words" });
        } else {
            host.thought("s1", "t1", "more");
        }

        // The ledger handed over all it had: only the channel knows.
        host.childrenClosed("s1", "t1", true);
        host.turnEnded("s1", "t1", "end_turn");

        for (let step = 0; step < 100 && backend.chunks.get("t1")?.at(-1)?.kind !== "turn_end"; step += 1) {
            // eslint-disable-next-line no-await-in-loop -- each tick must run before the next is armed
            await settle(POST_INTERVAL_MS);
        }

        expect(backend.chunks.get("t1")?.at(-1)).toStrictEqual({ dropped: true, helperEvents, kind: "turn_end", reason: "finished" });
    });
});

describe("a helper heard after its end", () => {
    it("is told as empty text, with none of its words", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.child("s1", "t1", "task1", { kind: "end", status: "completed" });
        host.child("s1", "t1", "task1", { kind: "resumed" });
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.slice(-2)).toStrictEqual([
            { kind: "child_end", spawnId: "task1", status: "completed" },
            { field: "text", kind: "child_text", spawnId: "task1", text: "" },
        ]);
    });
});

describe("a turn's file checkpoints", () => {
    const ID = `ckpt_${"b".repeat(40)}`;
    const checkpoint = (state: "after" | "before"): CheckpointEvent => {
        return { fileCount: 4, id: ID, kind: "checkpoint", state, status: "recorded" };
    };
    const checkpointPosts = (): Post[] => backend.posts.map(({ post }) => post).filter((post) => post.events.some((event) => event.kind === "checkpoint"));

    it("posts the before state after the turn's start and the after state before its end, each in a post of its own", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "fix it");
        await settle(POST_INTERVAL_MS);
        host.checkpoint("s1", "t1", checkpoint("before"));
        host.text("s1", "t1", "done");
        host.checkpoint("s1", "t1", checkpoint("after"));
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS * 4);

        expect((backend.chunks.get("t1") ?? []).map((event) => (event.kind === "checkpoint" ? `checkpoint:${event.state}` : event.kind))).toEqual([
            "turn_start",
            "checkpoint:before",
            "text",
            "checkpoint:after",
            "turn_end",
        ]);
        expect(checkpointPosts().every((post) => post.events.length === 1)).toBe(true);
    });

    it("keeps a turn's output and end when a receiver that predates the event refuses the post that carries one", async () => {
        // The older receiver's validator knows no `checkpoint` kind and refuses the whole post with a 400.
        backend.respond = (post) => (post.events.some((event) => event.kind === "checkpoint") ? Response.json({ error: "invalid" }, { status: 400 }) : undefined);

        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "fix it");
        await settle(POST_INTERVAL_MS);
        host.checkpoint("s1", "t1", checkpoint("before"));
        host.text("s1", "t1", "the reply");
        host.checkpoint("s1", "t1", checkpoint("after"));
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS * 6);

        expect((backend.chunks.get("t1") ?? []).map((event) => event.kind)).toEqual(["turn_start", "text", "turn_end"]);
        expect(checkpointPosts()).toHaveLength(1);
    });
});

describe("a turn on a linked server", () => {
    it("says so in a post of its own, and that is all: no server, no address", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "fix it");
        host.linkedServer("s1", "t1", false);
        host.linkedServer("s1", "t1", true);
        host.text("s1", "t1", "done");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS * 5);

        const events = backend.chunks.get("t1") ?? [];

        expect(events.map((event) => event.kind)).toEqual(["turn_start", "linked_server", "linked_server", "text", "turn_end"]);
        expect(events.filter((event) => event.kind === "linked_server")).toEqual([
            { kind: "linked_server", waiting: false },
            { kind: "linked_server", waiting: true },
        ]);
    });

    it("keeps the turn's output when a backend that predates the event refuses it", async () => {
        backend.respond = (post) => (post.events.some((event) => event.kind === "linked_server") ? Response.json({ error: "invalid" }, { status: 400 }) : undefined);

        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "fix it");
        host.linkedServer("s1", "t1", false);
        host.text("s1", "t1", "the reply");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS * 6);

        expect((backend.chunks.get("t1") ?? []).map((event) => event.kind)).toEqual(["turn_start", "text", "turn_end"]);
    });
});

describe("words the agent took into a turn", () => {
    it("stand in the turn where the agent took them, and what became of words that did not go in is a post of its own", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "fix it");
        host.text("s1", "t1", "on it");
        host.steerApplied("s1", "t1", "call-1", "go left");
        host.text("s1", "t1", " done");
        host.turnEnded("s1", "t1", "end_turn");
        host.steerOutcome("s1", "call-2", "handed_back");
        await settle(POST_INTERVAL_MS * 5);

        expect(backend.chunks.get("t1") ?? []).toEqual([
            expect.objectContaining({ kind: "turn_start" }),
            { kind: "text", text: "on it" },
            { callId: "call-1", kind: "steer", text: "go left" },
            { kind: "text", text: " done" },
            expect.objectContaining({ kind: "turn_end" }),
        ]);
        expect(backend.posts.some(({ post }) => post.threadId === undefined && post.events.some((event) => (event as { kind: string }).kind === "steer_outcome"))).toBe(true);
    });

    it("keeps the turn's output when a backend that predates the event refuses it", async () => {
        backend.respond = (post) => (post.events.some((event) => event.kind === "steer") ? Response.json({ error: "invalid" }, { status: 400 }) : undefined);

        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "fix it");
        host.steerApplied("s1", "t1", "call-1", "go left");
        host.text("s1", "t1", "the reply");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS * 6);

        expect((backend.chunks.get("t1") ?? []).map((event) => event.kind)).toEqual(["turn_start", "text", "turn_end"]);
    });
});

describe("opening a session", () => {
    it("posts session_open signed for the device, and keeps a turn waiting for the thread it names", async () => {
        const host = poster();

        await open(host);

        const [first] = backend.posts;

        expect(first?.post).toMatchObject({ deviceId: "dev1", events: [{ ...INFO, kind: "session_open" }], kind: "turn", sessionId: "s1", v: 1 });
        expect(first?.post.threadId).toBeUndefined();
        expect(first?.signature).toMatch(SIGNED);
    });

    it("carries the agent's own session id and what it advertised, and leaves out an id the core would refuse", async () => {
        const host = poster();
        const capabilities = { groups: { sessions: { load: { degradation: "none", supported: true } } }, reportedAt: 5, version: 1 } as const;

        host.sessionOpened("s1", { ...INFO, capabilities, nativeSessionId: "n".repeat(256) });
        host.sessionOpened("s2", { ...INFO, capabilities, nativeSessionId: "n".repeat(300) });
        await settle();

        expect(backend.posts[0]?.post.events[0]).toMatchObject({ capabilities, kind: "session_open", nativeSessionId: "n".repeat(256) });
        expect(backend.posts[1]?.post.events[0]).not.toHaveProperty("nativeSessionId");
    });

    it("leaves out an id the agent did not give", async () => {
        const host = poster();

        host.sessionOpened("s1", { ...INFO, nativeSessionId: "" });
        await settle();

        expect(backend.posts[0]?.post.events[0]).not.toHaveProperty("nativeSessionId");
    });

    it("carries the branch of the worktree the session works in, and neither its id nor anything about its path", async () => {
        const host = poster();

        host.sessionOpened("s1", { ...INFO, worktreeBranch: "neore/0a1b2c3d", worktreeId: "0a1b2c3d" });
        host.sessionOpened("s2", INFO);
        host.sessionOpened("s3", { ...INFO, worktreeBranch: "b".repeat(101), worktreeId: "0a1b2c3d" });
        await settle();

        expect(backend.posts[0]?.post.events[0]).toMatchObject({ kind: "session_open", worktree: { branch: "neore/0a1b2c3d" } });
        expect(backend.posts[0]?.post.events[0]).not.toHaveProperty("worktreeId");
        expect(backend.posts[1]?.post.events[0]).not.toHaveProperty("worktree");
        // A branch the backend would refuse is left out, so the open itself is not refused.
        expect(backend.posts[2]?.post.events[0]).not.toHaveProperty("worktree");
    });

    it("posts nothing while the computer is not paired", async () => {
        paired = undefined;

        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hello");
        await settle(1000);

        expect(backend.posts).toEqual([]);
    });
});

describe("pairing after a session opened", () => {
    it("opens the sessions that stayed local, so their next turn is posted", async () => {
        paired = undefined;

        const host = poster();

        await open(host);
        paired = "dev1";
        host.paired();
        await settle();
        host.turnStarted("s1", "t1", "hello");
        await settle(1000);

        expect(backend.chunks.get("t1")?.[0]).toMatchObject({ kind: "turn_start" });
    });

    it("posts no turn into a session the backend answers as ended", async () => {
        backend.respond = (post) => post.threadId === undefined ? Response.json({ ended: true, next: 0, threadId: "thread-1" }) : undefined;

        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hello");
        await settle(1000);

        expect(backend.chunks.get("t1")).toBeUndefined();
    });
});

describe("a session that never gets a thread", () => {
    it("ends a turn that started during session_open when the backend refuses the open", async () => {
        backend.respond = (post) => post.threadId === undefined ? Response.json({ error: "no" }, { status: 403 }) : undefined;

        const host = poster();

        host.sessionOpened("s1", INFO);
        host.turnStarted("s1", "t1", "hello");
        await settle(1000);

        expect(host.busy).toBe(false);
    });

    it("stops retrying session_open once the local session has ended", async () => {
        backend.failNext = ["network"];

        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hello");
        host.sessionEnded("s1", "closed");
        await settle(60_000);

        // One open, then a close: the failed open may have reached the backend before the answer was lost.
        expect(backend.posts.filter(({ post }) => post.close !== true)).toHaveLength(1);
        expect(backend.posts.filter(({ post }) => post.close === true)).toHaveLength(1);
        expect(host.busy).toBe(false);
    });
});

describe("a session and turns the backend started", () => {
    it("knows the thread already, so a prompt it received is posted at once, before the open is answered", async () => {
        const host = poster();

        backend.respond = (post) => post.threadId === undefined ? Response.json({ error: "slow" }, { status: 503 }) : undefined;
        host.sessionOpened("s1", INFO, "thread-1");
        host.turnReceived("s1", "t1", "fix it");
        await settle(POST_INTERVAL_MS);

        const turn = backend.posts.find(({ post }) => post.turnId === "t1");

        expect(turn?.post).toMatchObject({ events: [{ kind: "turn_start", text: "fix it" }], firstSeq: 0, threadId: "thread-1", turnId: "t1" });
    });

    it("posts a prompt typed here with `carriesHandoff` only when its turn carried the chat's pending handoff", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "plain");
        host.turnStarted("s1", "t2", "typed here", { carriesHandoff: true });
        await settle(POST_INTERVAL_MS);

        const plain = backend.posts.find(({ post }) => post.turnId === "t1")?.post;
        const carried = backend.posts.find(({ post }) => post.turnId === "t2")?.post;

        // On the post, not on the event: the event is what the backend stores.
        expect(plain?.events[0]).toEqual({ kind: "turn_start", text: "plain" });
        expect(plain).not.toHaveProperty("carriesHandoff");
        expect(carried?.events[0]).toEqual({ kind: "turn_start", text: "typed here" });
        expect(carried).toMatchObject({ carriesHandoff: true });
    });

    it("posts `typed` for a prompt typed in the window on its first post alone, and for no other prompt", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "typed here", { typed: true });
        host.text("s1", "t1", "On it.");
        await settle(POST_INTERVAL_MS);
        host.text("s1", "t1", " Done.");
        await settle(POST_INTERVAL_MS);
        host.turnStarted("s1", "t2", "a hook's prompt");
        host.turnReceived("s1", "t3", "from the backend");
        host.turnHeld("s1", "t4", "held for the session", "thread-1");
        await settle(POST_INTERVAL_MS);

        const postsOf = (turnId: string) => backend.posts.flatMap(({ post }) => (post.turnId === turnId ? [post] : []));
        const [first, ...later] = postsOf("t1");

        // On the post, not on the event: a backend that predates it refuses an event with a field it does not know.
        expect(first).toMatchObject({ typed: true });
        expect(first).not.toHaveProperty("carriesHandoff");
        expect(first?.events[0]).toEqual({ kind: "turn_start", text: "typed here" });
        expect(later.length).toBeGreaterThan(0);

        for (const post of [...later, ...postsOf("t2"), ...postsOf("t3"), ...postsOf("t4")]) {
            expect(post).not.toHaveProperty("typed");
        }
    });

    it("posts a turn the agent began itself with `ownTurn` on its first post alone, and no words for the person", async () => {
        const host = poster();

        await open(host);
        host.ownTurnStarted("s1", "t1");
        host.text("s1", "t1", "The build is green.");
        await settle(POST_INTERVAL_MS);
        host.text("s1", "t1", " All of it.");
        await settle(POST_INTERVAL_MS);

        const posts = backend.posts.flatMap(({ post }) => (post.turnId === "t1" ? [post] : []));

        // On the post, not on the event: the event is what the backend stores.
        expect(posts[0]).toMatchObject({ firstSeq: 0, ownTurn: true, threadId: "thread-1" });
        expect(posts[0]?.events).toEqual([{ kind: "turn_start", text: "" }, { kind: "text", text: "The build is green." }]);
        expect(posts.slice(1).length).toBeGreaterThan(0);
        expect(posts.slice(1).some((post) => "ownTurn" in post)).toBe(false);
    });

    it("posts the prompt once when the turn then starts: received and started are one turn, not two", async () => {
        const host = poster();

        await open(host);
        host.turnReceived("s1", "t1", "fix it");
        host.turnStarted("s1", "t1", "fix it");
        host.text("s1", "t1", "done");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")).toEqual([
            { kind: "turn_start", text: "fix it" },
            { kind: "text", text: "done" },
        ]);
    });

    it("ends a prompt that was queued and then withdrawn, so its stream does not wait for the reaper", async () => {
        const host = poster();

        await open(host);
        host.turnReceived("s1", "t1", "later");
        host.turnEnded("s1", "t1", "cancelled");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")).toEqual([
            { kind: "turn_start", text: "later" },
            { kind: "turn_end", reason: "cancelled" },
        ]);
    });
});

describe("a message held for a session that is not open yet", () => {
    it("posts its turn with the thread the command named, before any session link exists, and then runs under that one turn", async () => {
        const host = poster();

        host.turnHeld("s1", "t1", "fix it", "thread-7");
        await settle(POST_INTERVAL_MS);

        expect(backend.posts.find(({ post }) => post.turnId === "t1")?.post).toMatchObject({
            events: [{ kind: "turn_start", text: "fix it" }],
            firstSeq: 0,
            threadId: "thread-7",
        });

        // The session opens and the held message runs: the same turn goes on, with no second `turn_start`.
        await open(host);
        host.turnReceived("s1", "t1", "fix it");
        host.turnStarted("s1", "t1", "fix it");
        host.text("s1", "t1", "done");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")).toEqual([
            { kind: "turn_start", text: "fix it" },
            { kind: "text", text: "done" },
        ]);
    });

    it("keeps posting while it waits, so the backend's reaper does not time it out", async () => {
        const host = poster();

        host.turnHeld("s1", "t1", "fix it", "thread-7");
        await settle(POST_INTERVAL_MS);

        const before = backend.posts.length;

        await settle(KEEPALIVE_MS + 1000);
        expect(backend.posts.length).toBeGreaterThan(before);
    });

    it("ends with an error when it is never sent", async () => {
        const host = poster();

        host.turnHeld("s1", "t1", "fix it", "thread-7");
        host.turnEnded("s1", "t1", "failed", "the agent did not start");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")).toEqual([
            { kind: "turn_start", text: "fix it" },
            { error: "the agent did not start", kind: "turn_end", reason: "failed" },
        ]);
    });

    it("is not posted for a computer that is not paired", async () => {
        paired = undefined;

        const host = poster();

        host.turnHeld("s1", "t1", "fix it", "thread-7");
        await settle(1000);
        expect(backend.posts).toEqual([]);
    });

    it("ends a held message that expired while the app was down, at the seq the backend names", async () => {
        backend.chunks.set("t1", [{ kind: "turn_start", text: "fix it" }]);

        const host = poster();

        host.endLapsedTurn("s1", "t1", "thread-7", { error: "the agent did not open its session in time", reason: "failed" });
        await settle(POST_INTERVAL_MS * 2);

        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ error: "the agent did not open its session in time", kind: "turn_end", reason: "failed" });
    });
});

describe("an agent's own children", () => {
    it("are posted under the call that spawned them, long text in pieces, and the completion cut to what one post takes", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "delegate");
        host.child("s1", "t1", "task1", { kind: "text", text: "a".repeat(40_000) });
        host.child("s1", "t1", "task1", { id: "c1", kind: "tool", status: "completed", title: "Read", toolKind: "read" });
        host.child("s1", "t1", "task1", { durationMs: 58_000, kind: "end", status: "completed", text: "x".repeat(100_000) });
        await settle(POST_INTERVAL_MS * 4);

        const events = backend.chunks.get("t1") ?? [];
        const children = events.filter((event) => event.kind.startsWith("child_"));

        expect(children.map((event) => event.kind)).toEqual(["child_text", "child_text", "child_text", "child_tool", "child_end"]);
        expect(children.every((event) => "spawnId" in event && event.spawnId === "task1")).toBe(true);
        expect(children.filter((event) => event.kind === "child_text").map((event) => (event as { text: string }).text.length)).toEqual([16_000, 16_000, 8000]);
        expect((children.at(-1) as { text: string }).text).toHaveLength(30_000);
        expect(children.at(-1)).toMatchObject({ durationMs: 58_000 });
    });

    it("are not posted for a turn that is not running", async () => {
        const host = poster();

        await open(host);
        host.child("s1", "nothing", "task1", { kind: "text", text: "late" });
        await settle(POST_INTERVAL_MS * 2);
        expect(backend.chunks.has("nothing")).toBe(false);
    });
});

describe("a turn the backend ended first", () => {
    it("stops the agent on this computer, which makes good a cancel that never arrived", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hello");
        await settle(POST_INTERVAL_MS);
        // Stop, the reaper or a revoke ended it on the backend; the cancel call to this computer was lost.
        backend.ended.add("t1");
        host.text("s1", "t1", "still going");
        await settle(POST_INTERVAL_MS);

        expect(cancelled).toEqual([["s1", "t1"]]);
        expect(host.busy).toBe(false);
    });

    it("leaves a turn alone that this computer ended itself", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hello");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);

        expect(cancelled).toEqual([]);
    });
});

describe("a turn that changed files", () => {
    it("ends with its summary on the turn_end event, and the whole post stays under the backend's body cap", async () => {
        const host = poster();
        const summary = { files: [{ added: 2, path: "src/a.ts", removed: 1 }], patch: "--- a/src/a.ts\n+++ b/src/a.ts\n" };

        await open(host);
        host.turnStarted("s1", "t1", "edit it");
        host.turnEnded("s1", "t1", "end_turn", undefined, { summary });
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished", summary });
        expect(Math.max(...backend.bodyBytes)).toBeLessThan(256 * 1024);
    });

    it("sends the end of the turn again without its summary when the backend refuses the post, so the reply is still saved", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "edit it");
        backend.respond = (post) =>
            post.events.some((event) => event.kind === "turn_end" && event.summary !== undefined)
                ? Response.json({ error: "bad" }, { status: 400 })
                : undefined;
        host.turnEnded("s1", "t1", "end_turn", undefined, { summary: { files: [{ added: 1, path: "a.ts", removed: 0 }], patch: "+x\n" } });
        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished" });
        expect(backend.ended.has("t1")).toBe(true);
    });

    it("sends a turn with nothing changed exactly as before", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hi");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished" });
    });
});

describe("a turn", () => {
    it("merges deltas into one post per 250 ms, with consecutive seqs", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "hello");
        host.text("s1", "t1", "Hel");
        host.text("s1", "t1", "lo ");
        host.thought("s1", "t1", "hm");
        host.text("s1", "t1", "world");
        await settle(POST_INTERVAL_MS);

        const turnPosts = () => backend.posts.filter(({ post }) => post.turnId === "t1");

        expect(turnPosts()).toHaveLength(1);
        expect(turnPosts()[0]?.post).toMatchObject({ firstSeq: 0, threadId: "thread-1", turnId: "t1" });
        expect(turnPosts()[0]?.post.events.map((event) => event.kind)).toEqual(["turn_start", "text", "reasoning", "text"]);

        host.text("s1", "t1", "!");
        host.text("s1", "t1", "!");
        await settle(POST_INTERVAL_MS);

        expect(turnPosts()).toHaveLength(2);
        expect(turnPosts()[1]?.post).toMatchObject({ events: [{ kind: "text", text: "!!" }], firstSeq: 4 });
        expect(backend.texts("t1")).toBe("Hello world!!");
    });

    it("posts the agent's plan as one event, and a plan still waiting is replaced by the next", async () => {
        const host = poster();
        const first = [{ content: "Read", priority: "high" as const, status: "in_progress" as const }];
        const second = [{ content: "Read", priority: "high" as const, status: "completed" as const }];

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.plan("s1", "t1", first);
        host.text("s1", "t1", "ok");
        host.plan("s1", "t1", first);
        host.plan("s1", "t1", second);
        await settle(POST_INTERVAL_MS);

        // The three plan updates wait in one batch: the first and the repeat are replaced by the latest, which sits where the
        // last one was sent, after the text.
        expect(backend.chunks.get("t1")).toEqual([
            { kind: "turn_start", text: "go" },
            { kind: "text", text: "ok" },
            { entries: second, kind: "plan" },
        ]);
    });

    it("posts a call's output tail and its terminal's exit as an event of their own, cut, and only when they changed", async () => {
        const host = poster();
        const done = { exit: { code: 2, signal: "S".repeat(40) }, id: "c1", kind: "execute", output: `${"x".repeat(3000)}END`, status: "completed", title: "Run" };

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.tool("s1", "t1", { id: "c1", kind: "execute", status: "in_progress", title: "Run" });
        host.tool("s1", "t1", done);
        host.tool("s1", "t1", done);
        await settle(POST_INTERVAL_MS);

        const events = backend.chunks.get("t1") ?? [];

        expect(events.map((event) => event.kind)).toEqual(["turn_start", "tool", "tool", "tool_output"]);
        expect(events[2]).toEqual({ id: "c1", kind: "tool", status: "completed", title: "Run", toolKind: "execute" });

        const printed = events.find((event) => event.kind === "tool_output");

        // A report that does not say the terminal ran the title says it did not.
        expect(printed).toMatchObject({ exit: { code: 2, signal: "S".repeat(32) }, exitOfTitle: false, id: "c1" });
        expect(printed && "output" in printed ? printed.output : "").toHaveLength(2000);
        expect(printed && "output" in printed ? printed.output.endsWith("END") : false).toBe(true);
    });

    it("posts a call's state once while only its output moves, and again when the state changes, also back to an earlier one", async () => {
        const host = poster();
        const report = (status: string, output: string) => host.tool("s1", "t1", { id: "c1", kind: "execute", output, status, title: "Run" });

        await open(host);
        host.turnStarted("s1", "t1", "go");

        for (let step = 0; step < 50; step += 1) {
            report("in_progress", `line ${String(step)}`);
            host.text("s1", "t1", `${String(step)} `);
        }

        report("completed", "done");
        report("in_progress", "again");
        report("in_progress", "again");
        await settle(POST_INTERVAL_MS);

        const events = backend.chunks.get("t1") ?? [];
        const states = events.filter((event) => event.kind === "tool").map((event) => (event as { status: string }).status);

        expect(states).toEqual(["in_progress", "completed", "in_progress"]);
        // The last output of the call is never lost, and the text stays in the order it was said.
        expect(events.findLast((event) => event.kind === "tool_output")).toMatchObject({ output: "again" });
        expect(backend.texts("t1")).toBe(Array.from({ length: 50 }, (_, step) => `${String(step)} `).join(""));
    });

    it("keeps two calls whose ids share their first 128 characters as two calls, each with its own output", async () => {
        const host = poster();
        const shared = "c".repeat(128);
        const first = { exit: { code: 0 }, id: `${shared}-a`, kind: "execute", output: "one", status: "completed", title: "A" };
        const second = { exit: { code: 0 }, id: `${shared}-b`, kind: "execute", output: "two", status: "completed", title: "B" };

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.tool("s1", "t1", first);
        host.tool("s1", "t1", second);
        await settle(POST_INTERVAL_MS);

        const tools = (backend.chunks.get("t1") ?? []).filter((event) => event.kind === "tool");
        const ids = tools.map((event) => (event as { id: string }).id);

        expect(new Set(ids).size).toBe(2);
        expect(ids.every((id) => Buffer.byteLength(id) <= 128)).toBe(true);
        const outputs = (backend.chunks.get("t1") ?? []).filter((event) => event.kind === "tool_output").map((event) => (event as { output: string }).output);

        expect(outputs).toHaveLength(2);
        expect(outputs).toEqual(expect.arrayContaining(["one", "two"]));
    });

    it("never posts twice inside the interval", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);

        const before = backend.posts.length;

        // Ten deltas, 10 ms apart, all inside one interval; each wait must finish before the next delta.
        for (let step = 0; step < 10; step += 1) {
            host.text("s1", "t1", String(step));
            // eslint-disable-next-line no-await-in-loop -- each wait must finish before the next delta: ten deltas, 10 ms apart, all inside one interval
            await settle(10);
        }

        expect(backend.posts.slice(before).length).toBeLessThanOrEqual(1);
    });

    it("sends the same batch again after a failure, and everything queued meanwhile after it", async () => {
        const host = poster();

        await open(host);
        backend.failNext = ["network", 503];
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "a");
        await settle(POST_INTERVAL_MS);
        host.text("s1", "t1", "b");
        await settle(60_000);

        const turnPosts = backend.posts.filter(({ post }) => post.turnId === "t1");

        // Two failed tries and the one that landed carry the same first events at the same seqs.
        expect(turnPosts[0]?.post.events).toEqual(turnPosts[1]?.post.events);
        expect(turnPosts[0]?.post.firstSeq).toBe(0);
        expect(turnPosts[2]?.post.firstSeq).toBe(0);
        expect(backend.texts("t1")).toBe("ab");
    });

    it("answers a 409 by resending, and the backend writes only what it lacked", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "one");
        await settle(POST_INTERVAL_MS);

        // The backend forgets nothing, but claims the next post starts past what it holds.
        backend.respond = (post) => {
            backend.respond = undefined;

            return post.turnId === "t1" ? Response.json({ error: "gap", next: 2 }, { status: 409 }) : undefined;
        };
        host.text("s1", "t1", "two");
        await settle(POST_INTERVAL_MS * 2);

        expect(backend.texts("t1")).toBe("onetwo");
        expect(backend.chunks.get("t1")).toHaveLength(3);
    });

    it("ends with turn_end and stops: nothing after it is posted, and the running-turns file is emptied", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "done");
        host.turnEnded("s1", "t1", "end_turn");
        host.text("s1", "t1", "late");
        await settle(POST_INTERVAL_MS);
        await settle(KEEPALIVE_MS * 2);

        expect(backend.ended.has("t1")).toBe(true);
        expect(backend.chunks.get("t1")?.at(-1)).toEqual({ kind: "turn_end", reason: "finished" });
        expect(backend.texts("t1")).toBe("done");
        await host.persisted();
        expect(await runningTurns()).toMatchObject({ turns: [] });
        expect(host.busy).toBe(false);
    });

    it("stops posting when the backend says the turn ended (the reaper timed it out)", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);
        backend.ended.add("t1");
        host.text("s1", "t1", "late");
        await settle(POST_INTERVAL_MS);

        const count = backend.posts.length;

        host.text("s1", "t1", "later");
        await settle(KEEPALIVE_MS * 2);

        expect(backend.posts).toHaveLength(count);
    });

    it("drops a turn the backend refuses instead of retrying for ever", async () => {
        const host = poster();

        await open(host);
        backend.failNext = [403];
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);
        await settle(120_000);

        expect(backend.posts.filter(({ post }) => post.turnId === "t1")).toHaveLength(1);
        expect(host.busy).toBe(false);
    });

    it("waits out the interval before it resends after a 409", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "one");
        await settle(POST_INTERVAL_MS);
        backend.respond = (post) => {
            backend.respond = undefined;

            return post.turnId === "t1" ? Response.json({ error: "gap", next: 2 }, { status: 409 }) : undefined;
        };
        host.text("s1", "t1", "two");
        await settle(POST_INTERVAL_MS);

        const turnPosts = backend.posts.filter(({ post }) => post.turnId === "t1");

        expect(turnPosts).toHaveLength(2);

        await settle(POST_INTERVAL_MS);

        const all = backend.posts.filter(({ post }) => post.turnId === "t1");

        expect(all).toHaveLength(3);
        expect((all[2]?.at ?? 0) - (all[1]?.at ?? 0)).toBeGreaterThanOrEqual(POST_INTERVAL_MS);
        expect(backend.texts("t1")).toBe("onetwo");
    });

    it.each([400, 413])("drops a turn the backend answers %i for, instead of resending it for ever", async (status) => {
        const host = poster();

        await open(host);
        backend.failNext = [status];
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);
        await settle(KEEPALIVE_MS * 4);

        expect(backend.posts.filter(({ post }) => post.turnId === "t1")).toHaveLength(1);
        expect(host.busy).toBe(false);
    });

    it("cuts a permission request to the backend's limits, so a long command does not get the post refused", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.permissionRequested("s1", "t1", {
            command: "x".repeat(50_000),
            folder: "f".repeat(900),
            kind: "permission_request",
            options: Array.from({ length: 30 }, (_, index) => {
                return { kind: "allow_once".padEnd(200, "k"), name: "n".repeat(500), optionId: `${"o".repeat(300)}${String(index)}` };
            }),
            requestId: "r".repeat(300),
            target: "t".repeat(9000),
            tool: "T".repeat(2000),
        });
        host.permissionResolved("s1", "t1", "r".repeat(300), "allowed");
        await settle(POST_INTERVAL_MS);

        const [, request, resolved] = backend.chunks.get("t1") ?? [];

        expect(request).toMatchObject({ kind: "permission_request" });

        const asked = request as Extract<HostEvent, { kind: "permission_request" }>;

        expect(asked.command).toHaveLength(10_000);
        expect(asked.folder).toHaveLength(500);
        expect(asked.target).toHaveLength(2000);
        expect(asked.tool).toHaveLength(500);
        expect(asked.requestId).toHaveLength(128);
        expect(asked.options).toHaveLength(16);
        expect(asked.options.every((option) => option.kind.length <= 64 && option.name.length <= 200 && option.optionId.length <= 128)).toBe(true);
        expect(resolved).toMatchObject({ kind: "permission_resolved", requestId: asked.requestId });
    });

    it("keeps every body under the backend's cap for a prompt and output in a script that takes three bytes a character", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "漢".repeat(90_000));

        for (let step = 0; step < 40; step += 1) {
            host.text("s1", "t1", "字".repeat(16_000));
            host.text("s1", "t1", "\"\\".repeat(4000));
        }

        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS * 80);

        const turnBodies = backend.posts.flatMap(({ post }, index) => post.turnId === "t1" ? [backend.bodyBytes[index] ?? 0] : []);

        expect(turnBodies.length).toBeGreaterThan(1);
        expect(Math.max(...turnBodies)).toBeLessThan(256 * 1024);
        expect(backend.chunks.get("t1")?.[0]).toMatchObject({ kind: "turn_start" });
        expect(backend.chunks.get("t1")).toHaveLength(81);
    });

    it("posts a keepalive while the turn is silent, so the reaper does not time it out", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);

        const before = backend.posts.length;

        await settle(KEEPALIVE_MS);

        const [ping] = backend.posts.slice(before);

        expect(ping?.post).toMatchObject({ events: [], firstSeq: 1, turnId: "t1" });
    });

    it("posts at once when the computer wakes, before the keepalive timer, so a turn the backend timed out is taken up again", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);

        const before = backend.posts.length;

        host.wake();
        await settle();

        expect(backend.posts.slice(before).map(({ post }) => post)).toMatchObject([{ events: [], firstSeq: 1, turnId: "t1" }]);

        // The keepalive that was waiting is replaced, not doubled.
        await settle(KEEPALIVE_MS - 1);
        expect(backend.posts).toHaveLength(before + 1);
    });

    it("carries a permission request with the agent's options only, and its resolution", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.permissionRequested("s1", "t1", {
            kind: "permission_request",
            options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }],
            requestId: "r1",
            tool: "Bash",
        });
        host.permissionResolved("s1", "t1", "r1", "allowed");
        await settle(POST_INTERVAL_MS);

        expect(backend.chunks.get("t1")?.map((event) => event.kind)).toEqual(["turn_start", "permission_request", "permission_resolved"]);
    });
});

describe("the signed post", () => {
    it("never follows a redirect, so the signed body goes to the configured endpoint only", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);

        expect(backend.redirects.length).toBeGreaterThanOrEqual(2);
        expect(backend.redirects.every((mode) => mode === "error")).toBe(true);
    });

    it("keeps the batch and tries it again when fetch rejects a redirect", async () => {
        const original = backend.fetch;
        let rejected = 0;

        const flaky = async (url: URL | string, init?: RequestInit): Promise<Response> => {
            if (rejected === 0 && String(init?.body).includes(String.raw`\"turnId\"`)) {
                rejected += 1;
                throw new TypeError("fetch failed: unexpected redirect");
            }

            return await original(url, init);
        };

        const retrying = poster(undefined, flaky as typeof fetch);

        await open(retrying);
        retrying.turnStarted("s1", "t2", "go");
        await settle(60_000);

        expect(rejected).toBe(1);
        expect(backend.chunks.get("t2")?.[0]).toMatchObject({ kind: "turn_start" });
    });
});

describe("a turn that begins while the earlier one is still ending", () => {
    it("keeps the batch and sends it again unchanged on a 409 that names no next", async () => {
        const host = poster();

        await open(host);
        backend.failNext = [409, 409];
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "hello");
        await settleInSteps(60_000);

        const turnPosts = backend.posts.filter(({ post }) => post.turnId === "t1");

        expect(turnPosts.length).toBeGreaterThanOrEqual(3);
        expect(turnPosts[1]?.post.events).toEqual(turnPosts[0]?.post.events);
        expect(turnPosts[2]?.post.firstSeq).toBe(0);
        expect(backend.texts("t1")).toBe("hello");
        expect(logs).toEqual([]);
    });
});

describe("a computer the backend no longer knows", () => {
    it("retries a 401 that passes (a clock blip) and keeps the turn", async () => {
        const host = poster();

        await open(host);
        backend.failNext = [401, 401, 401];
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "hello");
        await settle(60_000);

        expect(backend.texts("t1")).toBe("hello");
        expect(logs).toEqual([]);
    });

    it("stops a turn whose posts keep answering 401 for a minute, and says why once", async () => {
        const host = poster();

        await open(host);
        backend.respond = (post) => post.turnId === undefined ? undefined : Response.json({ error: "unauthorized" }, { status: 401 });
        host.turnStarted("s1", "t1", "go");
        host.turnStarted("s1", "t2", "again");
        await settleInSteps(180_000);

        const posts = backend.posts.length;

        await settleInSteps(180_000);

        expect(host.busy).toBe(false);
        expect(backend.posts).toHaveLength(posts);
        expect(logs.filter((message) => message.includes("no longer accepts this computer"))).toHaveLength(1);
        await host.persisted();
        expect(await runningTurns()).toMatchObject({ turns: [] });
    });

    describe("that was removed from the account", () => {
        const NOTICE = { error: "device_removed", payload: "the notice", signature: "signed with the device's own secret" };
        const answering = (body: unknown, status = 401) => {
            backend.respond = () => Response.json(body, { status });
        };
        const removable = () => {
            const stopped: string[] = [];
            const removed = new RemovedDevices(path.join(scratch, "removed.json"), () => {});
            const host = poster(undefined, undefined, {
                holds: (deviceId, payload, signature) => deviceId === paired && payload === NOTICE.payload && signature === NOTICE.signature,
                onRemoved: (deviceId) => {
                    stopped.push(deviceId);
                    removed.add(deviceId);
                },
                removed,
            });

            return { host, stopped };
        };

        it("stops its agents once, for the signed notice, and posts nothing more", async () => {
            const { host, stopped } = removable();

            await open(host);
            await open(host, "s2");
            answering(NOTICE);
            host.turnStarted("s1", "t1", "go");
            host.turnStarted("s2", "t2", "go");
            await settle();

            expect(stopped).toEqual(["dev1"]);

            const posts = backend.posts.length;

            await open(host, "s3");
            await settleInSteps(120_000);

            expect(host.busy).toBe(false);
            expect(backend.posts).toHaveLength(posts);
        });

        it.each([
            ["a bare 401, which a wrong clock gets too", { error: "unauthorized" }, 401],
            ["the word without a signature", { error: "device_removed" }, 401],
            ["an answer that is no object", null, 401],
            ["a notice whose signature does not hold", { ...NOTICE, signature: "made up" }, 401],
            ["the notice of another pairing", { ...NOTICE, payload: "for another computer" }, 401],
            ["the notice under another status", NOTICE, 403],
            ["a server error", NOTICE, 500],
        ])("does not stop them for %s, however long it goes on", async (_case, body, status) => {
            const { host, stopped } = removable();

            await open(host);
            answering(body, status);
            // The idle session's question first, which is the only post there is without a turn.
            await host.checkSessions();
            host.turnStarted("s1", "t1", "go");
            await settleInSteps(180_000);

            expect(stopped).toEqual([]);
        });

        it("learns it from the one question of a session that is idle, and asks no more", async () => {
            const { host, stopped } = removable();

            await open(host);
            answering(NOTICE);
            await host.checkSessions();
            await host.checkSessions();

            expect(stopped).toEqual(["dev1"]);
            expect(backend.posts.filter(({ post }) => post.check === true)).toHaveLength(1);
        });

        it("learns it from a session whose open was refused, when there is no other", async () => {
            const { host, stopped } = removable();

            answering({ error: "access_refused" }, 403);
            await open(host);
            await open(host, "s2");
            answering(NOTICE);
            await host.checkSessions();

            expect(stopped).toEqual(["dev1"]);
            expect(backend.posts.filter(({ post }) => post.check === true)).toHaveLength(1);
        });

        it("asks for a session whose open was refused only while it is open and no other can, and never ends it for the answer", async () => {
            const { host, stopped } = removable();
            const asked = () => backend.posts.filter(({ post }) => post.check === true).map(({ post }) => post.sessionId);

            answering({ error: "access_refused" }, 403);
            await open(host);
            answering({ ended: true, next: 0 }, 200);
            await host.checkSessions();

            expect(asked()).toEqual(["s1"]);
            expect(over).toEqual([]);

            backend.respond = undefined;
            await open(host, "s2");
            await host.checkSessions();

            expect(asked()).toEqual(["s1", "s2"]);

            host.sessionEnded("s1", "closed");
            host.sessionEnded("s2", "closed");
            await settle();
            await host.checkSessions();

            expect(asked()).toEqual(["s1", "s2"]);
            expect(stopped).toEqual([]);
        });

        it("reads no more of a refusal than a notice can hold, and counts none of an idle session's towards a revoked computer", async () => {
            const { host, stopped } = removable();

            await open(host);
            answering({ ...NOTICE, padding: "x".repeat(16 * 1024) });

            for (let asked = 0; asked < 10; asked += 1) {
                // eslint-disable-next-line no-await-in-loop -- one question a minute, as the timer asks them
                await host.checkSessions();
                // eslint-disable-next-line no-await-in-loop -- as above
                await settle(60_000);
            }

            expect(stopped).toEqual([]);
            expect(logs.some((line) => line.includes("no longer accepts this computer"))).toBe(false);
        });

        it("posts again under a new pairing", async () => {
            const { host } = removable();

            await open(host);
            answering(NOTICE);
            host.turnStarted("s1", "t1", "go");
            await settle();
            backend.respond = undefined;
            paired = "dev2";
            await open(host, "s2");
            host.turnStarted("s2", "t2", "go");
            await settle();

            expect(backend.posts.at(-1)?.post).toMatchObject({ deviceId: "dev2", turnId: "t2" });
        });
    });

    it("starts the count again after a long gap, so one later 401 does not drop the turn", async () => {
        const host = poster();

        await open(host);
        backend.failNext = [401, 401, 401, 401];
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "hello");
        await settleInSteps(15_000);

        expect(backend.posts.filter(({ post }) => post.turnId === "t1")).toHaveLength(4);

        // The computer slept: the clock moved on, the pending retry did not.
        clock += 3_600_000;
        backend.failNext = [401];
        await settleInSteps(60_000);

        expect(backend.texts("t1")).toBe("hello");
        expect(logs).toEqual([]);
    });

    it("does not count 401s across an answer in between", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);
        backend.failNext = [401, 401, 401, 401];
        host.text("s1", "t1", "a");
        await settleInSteps(100_000);
        backend.failNext = [401, 401, 401, 401];
        host.text("s1", "t1", "b");
        await settleInSteps(100_000);

        expect(backend.texts("t1")).toBe("ab");
        expect(logs).toEqual([]);
    });
});

describe("a session that ends locally", () => {
    const closes = () => backend.posts.filter(({ post }) => post.close === true);

    it("tells the backend after its last turn was delivered, not before", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        host.text("s1", "t1", "done");
        host.turnEnded("s1", "t1", "end_turn");
        host.sessionEnded("s1", "closed");
        await settle(POST_INTERVAL_MS);

        const [close] = closes();
        const endIndex = backend.posts.findIndex(({ post }) => post.events.some((event) => event.kind === "turn_end"));

        expect(closes()).toHaveLength(1);
        expect(close?.post).toMatchObject({ close: true, deviceId: "dev1", events: [], kind: "turn", sessionId: "s1", v: 1 });
        expect(close?.post.threadId).toBeUndefined();
        expect(close?.signature).toMatch(SIGNED);
        expect(backend.posts.indexOf(close as never)).toBeGreaterThan(endIndex);
    });

    it("holds the close while a turn's output is still being retried", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);
        backend.failNext = [503, 503];
        host.turnEnded("s1", "t1", "end_turn");
        host.sessionEnded("s1", "closed");
        await settle(POST_INTERVAL_MS);

        expect(closes()).toHaveLength(0);

        await settle(60_000);

        expect(backend.ended.has("t1")).toBe(true);
        expect(closes()).toHaveLength(1);
    });

    it("forgets an ended session's id once the report held for it is posted, and before the close", async () => {
        const host = poster();
        const bookkeeping = host as unknown as Record<"endedSessions", Set<string>>;

        await open(host);
        host.sessionState("s1", { usage: { size: 200_000, used: 10 } });
        host.sessionEnded("s1", "closed");
        await settle(POST_INTERVAL_MS);

        const reportIndex = backend.posts.findIndex(({ post }) => (post.events[0] as { kind?: string } | undefined)?.kind === "session_state");

        expect(reportIndex).toBeGreaterThanOrEqual(0);
        expect(backend.posts.indexOf(closes()[0] as never)).toBeGreaterThan(reportIndex);
        expect(bookkeeping.endedSessions.size).toBe(0);
    });

    it("sends the close at once when no turn ever ran", async () => {
        const host = poster();

        await open(host);
        host.sessionEnded("s1", "closed");
        await settle();

        expect(closes()).toHaveLength(1);
    });

    it("tries a close that failed again until the backend answers it, however long that takes", async () => {
        const host = poster();
        let down = true;

        await open(host);
        backend.respond = (post) => down && post.close === true ? Response.json({ error: "down" }, { status: 503 }) : undefined;
        host.sessionEnded("s1", "agent_ended");
        await settleInSteps(600_000);
        down = false;
        await settleInSteps(30_000);

        const answered = closes().length;

        await settleInSteps(60_000);

        expect(answered).toBeGreaterThan(7);
        expect(closes()).toHaveLength(answered);
    });

    it("closes a session that ended while its session_open was still in flight, once the backend has answered it", async () => {
        let release = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const host = poster(undefined, async (url, init) => {
            const { payload } = JSON.parse(String(init?.body)) as { payload: string };
            const post = JSON.parse(payload) as Post;

            if (post.close !== true && post.threadId === undefined) {
                await gate;
            }

            return await backend.fetch(String(url), init);
        });

        host.sessionOpened("s1", INFO);
        await settle();
        host.sessionEnded("s1", "closed");
        await settle(POST_INTERVAL_MS);

        // The open has not been answered: a close sent now would be answered "unknown" and the open would then create a session.
        expect(closes()).toHaveLength(0);

        release();
        await settle(POST_INTERVAL_MS);

        expect(closes()).toHaveLength(1);
        expect(backend.posts.findIndex(({ post }) => post.close === true)).toBeGreaterThan(0);
    });

    it("posts a usage report held for a session that ended during its session_open to the thread the open answers with, before the close", async () => {
        const isOpen = (post: Post) => (post.events[0] as { kind?: string } | undefined)?.kind === "session_open";
        const reports = () => backend.posts.filter(({ post }) => (post.events[0] as { kind?: string } | undefined)?.kind === "session_state");
        let release = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        backend.respond = (post) => isOpen(post) ? Response.json({ ended: false, next: 0, threadId: "thread-held" }) : undefined;

        const host = poster(undefined, async (url, init) => {
            const { payload } = JSON.parse(String(init?.body)) as { payload: string };

            if (isOpen(JSON.parse(payload) as Post)) {
                await gate;
            }

            return await backend.fetch(String(url), init);
        });

        host.sessionOpened("s1", INFO);
        await settle();
        host.sessionState("s1", { usage: { size: 200_000, used: 9 } });
        host.sessionEnded("s1", "closed");
        await settle(4000);

        // The open is unanswered: the report waits for the thread, and the close waits for the report.
        expect(reports()).toHaveLength(0);
        expect(closes()).toHaveLength(0);

        release();
        await settle(4000);

        expect(reports()).toHaveLength(1);
        expect(reports()[0]?.post).toMatchObject({ sessionId: "s1" });
        expect(reports()[0]?.post.events[0]).toMatchObject({ usage: { size: 200_000, used: 9 } });
        expect(closes()).toHaveLength(1);
        expect(backend.posts.indexOf(reports()[0] as never)).toBeLessThan(backend.posts.indexOf(closes()[0] as never));
    });

    it("sends no close for a session the backend refused to open", async () => {
        const host = poster();

        backend.respond = (post) => post.close === true ? undefined : Response.json({ error: "no" }, { status: 403 });
        await open(host);
        host.sessionEnded("s1", "closed");
        await settle(60_000);

        expect(closes()).toHaveLength(0);
    });

    it("has nothing to close for a session that stayed local", async () => {
        paired = undefined;

        const host = poster();

        await open(host);
        host.sessionEnded("s1", "closed");
        await settle(60_000);

        expect(backend.posts).toEqual([]);
    });
});

describe("a restart", () => {
    it("ends a turn the previous run left behind as interrupted, at the seq the backend names", async () => {
        await writeFile(path.join(scratch, "acp-host-turns.json"), JSON.stringify({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "t-old" }] }));
        backend.chunks.set("t-old", [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "half" },
        ]);

        const host = poster();

        await host.recover();
        await settle(POST_INTERVAL_MS * 2);

        const posts = backend.posts.filter(({ post }) => post.turnId === "t-old");

        // A probe far past anything written is answered 409 with where the backend is; the end goes there.
        expect(posts[0]?.post.firstSeq).toBeGreaterThan(1_000_000);
        expect(posts[1]?.post).toMatchObject({ events: [{ kind: "turn_end", reason: "interrupted" }], firstSeq: 2, threadId: "thread-9" });
        expect(backend.chunks.get("t-old")?.at(-1)).toEqual({ kind: "turn_end", reason: "interrupted" });
        await host.persisted();
        expect(await runningTurns()).toMatchObject({ turns: [] });
    });

    it("keeps a turn left behind while this computer is not paired, and ends it once it is", async () => {
        await writeFile(path.join(scratch, "acp-host-turns.json"), JSON.stringify({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "t-old" }] }));
        backend.chunks.set("t-old", [{ kind: "turn_start", text: "x" }]);
        paired = undefined;

        const host = poster();

        await host.recover();
        await settle(POST_INTERVAL_MS * 3);
        await host.persisted();

        expect(backend.posts).toHaveLength(0);
        expect(await runningTurns()).toMatchObject({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "t-old" }] });

        paired = "dev1";
        await settle(60_000);

        expect(backend.chunks.get("t-old")?.at(-1)).toEqual({ kind: "turn_end", reason: "interrupted" });
    });

    it("still ends a turn the last run left when a replayed message rewrites the file first", async () => {
        await writeFile(path.join(scratch, "acp-host-turns.json"), JSON.stringify({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "t-old" }] }));
        backend.chunks.set("t-old", [{ kind: "turn_start", text: "x" }]);

        const host = poster();
        const leftovers = await host.readLeftovers();

        // The replay of a held message opens a channel, which rewrites the file of running turns.
        host.turnHeld("s2", "t-held", "go", "thread-2");
        await host.persisted();

        // The file keeps the turn that is still to be ended, beside the new one.
        expect(await runningTurns()).toMatchObject({
            turns: [
                { sessionId: "s2", threadId: "thread-2", turnId: "t-held" },
                { sessionId: "old", threadId: "thread-9", turnId: "t-old" },
            ],
        });

        await host.recover(leftovers);
        await settle(POST_INTERVAL_MS * 2);

        expect(backend.chunks.get("t-old")?.at(-1)).toEqual({ kind: "turn_end", reason: "interrupted" });
        // The held message's own turn is not ended: it has a channel, and runs when its session opens.
        expect(backend.chunks.get("t-held")?.some((event) => event.kind === "turn_end")).toBe(false);
    });

    /** A read that fails is tried again after short pauses: the fake clock passes each one once the failed read has come back. */
    const withPauses = async <Value>(work: Promise<Value>): Promise<Value> => {
        let finished = false;
        const watched = (async () => {
            try {
                await work;
            } finally {
                finished = true;
            }
        })();

        for (let turns = 0; !finished && turns < 200; turns += 1) {
            // eslint-disable-next-line no-await-in-loop -- one look at a time
            await realTick();
            // eslint-disable-next-line no-await-in-loop -- as above
            await settle(100);
        }

        await watched;

        return await work;
    };

    // A file the user may not read (root may read anything, and on Windows a mode only makes a file read-only, so there is nothing to refuse).
    it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("leaves a running-turns file that cannot be read alone, and keeps what it holds once it can be read", async () => {
        const file = path.join(scratch, "acp-host-turns.json");

        await writeFile(file, JSON.stringify({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "t-old" }] }));
        await chmod(file, 0o000);

        const host = poster();

        expect(await withPauses(host.readLeftovers())).toEqual([]);
        host.turnHeld("s2", "t-held", "go", "thread-2");
        await withPauses(host.persisted());
        await chmod(file, 0o600);

        // Nothing was written over it, and the person was told it could not be read, not that it could not be recorded.
        expect(await runningTurns()).toEqual({ turns: [{ sessionId: "old", threadId: "thread-9", turnId: "t-old" }] });
        expect(logs.some((line) => line.includes("could not be read"))).toBe(true);
        expect(logs.some((line) => line.includes("could not record"))).toBe(false);

        // Readable now: the next write takes in what the file held, beside this run's turns.
        host.turnHeld("s3", "t-more", "go", "thread-3");
        await withPauses(host.persisted());

        expect(await runningTurns()).toMatchObject({
            turns: expect.arrayContaining([
                expect.objectContaining({ turnId: "t-old" }),
                expect.objectContaining({ turnId: "t-held" }),
                expect.objectContaining({ turnId: "t-more" }),
            ]),
        });
    });

    it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("does not list a turn again that already has a channel when the file is read late", async () => {
        const file = path.join(scratch, "acp-host-turns.json");

        await writeFile(file, JSON.stringify({ turns: [{ sessionId: "s1", threadId: "thread-9", turnId: "t-old" }] }));
        await chmod(file, 0o000);

        const host = poster();

        await withPauses(host.readLeftovers());
        // The same turn is taken up again by a replayed message, and the file can be read at the next write.
        host.turnHeld("s1", "t-old", "go", "thread-9");
        await withPauses(host.persisted());
        await chmod(file, 0o600);
        host.turnHeld("s3", "t-more", "go", "thread-3");
        await host.persisted();
        host.turnEnded("s1", "t-old", "end_turn");
        await settle(POST_INTERVAL_MS * 3);
        host.turnHeld("s4", "t-last", "go", "thread-4");
        await host.persisted();

        // t-old ended: it is not listed as one the last run left.
        expect(JSON.stringify(await runningTurns())).not.toContain("t-old");
    });

    it("records a running turn on disk once its thread is known", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle(POST_INTERVAL_MS);
        await host.persisted();

        expect(await runningTurns()).toMatchObject({ turns: [{ sessionId: "s1", threadId: "thread-1", turnId: "t1" }] });
    });
});

describe("what the agent reports about itself", () => {
    const usage = (used: number) => {
        return { size: 200_000, used };
    };

    // The state posts the backend received, in order. A state report is not a turn event (`HostEvent`), so its kind is read off the raw event.
    const statePosts = () => backend.posts.filter((entry) => (entry.post.events[0] as { kind?: string } | undefined)?.kind === "session_state");

    it("does not hold one session's report behind another session's stalled post", async () => {
        const host = poster();
        let release = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
        const stalled = new Promise<void>((resolve) => {
            release = resolve;
        });

        await open(host, "s1");
        await open(host, "s2");
        backend.gate = (post) => post.sessionId === "s1" ? stalled : undefined;

        host.sessionState("s1", { usage: usage(10) });
        host.sessionState("s2", { usage: usage(20) });
        await settle(2000);

        // s1's post is still waiting for its answer; s2's report is posted all the same.
        expect(statePosts().map((entry) => entry.post.sessionId)).toEqual(expect.arrayContaining(["s1", "s2"]));

        release();
        backend.gate = undefined;
        await settle(2000);
    });

    it("posts a report as a turn-less session post, signed, once the session has its thread", async () => {
        const host = poster();

        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        expect(backend.posts).toEqual([]);

        await open(host);

        const observedAt = clock;

        host.sessionState("s1", { usage: usage(20) });
        await settle(2000);

        expect(statePosts()).toHaveLength(1);
        expect(statePosts()[0]?.post).toMatchObject({ deviceId: "dev1", kind: "turn", sessionId: "s1", v: 1 });
        expect(statePosts()[0]?.post).not.toHaveProperty("threadId");
        expect(statePosts()[0]?.post).not.toHaveProperty("turnId");
        // `at` is when the value was observed, not when it was sent: the backend orders reports by it.
        expect(statePosts()[0]?.post.events).toEqual([{ at: observedAt, kind: "session_state", seq: expect.any(Number), usage: usage(20) }]);
        expect(statePosts()[0]?.signature).toMatch(SIGNED);
    });

    it("numbers each report in the order it was observed, so a report observed later carries the higher number whatever the clock says", async () => {
        const host = poster();

        await open(host);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        // The desktop clock moves back between the two observations: the number still rises, so the backend keeps the newer one.
        clock -= 60_000;
        host.sessionState("s1", { usage: usage(11) });
        await settle(2000);

        const sent = statePosts().map((entry) => entry.post.events[0] as unknown as { at: number; seq?: number; usage?: unknown });

        expect(sent[1]?.seq).toBe((sent[0]?.seq ?? 0) + 1);
        expect(sent[1]?.at).toBeLessThan(sent[0]?.at ?? 0);
    });

    it("numbers a restarted desktop's reports above the ones the earlier process sent for the same session", async () => {
        const earlier = poster();

        await open(earlier);
        earlier.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        const before = (statePosts().at(-1)?.post.events[0] as { seq?: number } | undefined)?.seq ?? 0;

        // The desktop restarts a minute later and reopens the session the backend already holds.
        await settle(60_000);
        const restarted = poster();

        await open(restarted);
        restarted.sessionState("s1", { usage: usage(11) });
        await settle(2000);

        expect((statePosts().at(-1)?.post.events[0] as { seq?: number } | undefined)?.seq ?? 0).toBeGreaterThan(before);
    });

    it("sends the newest value of each field once, however many updates arrive inside the window", async () => {
        const host = poster();

        await open(host);

        for (const used of [1, 2, 3, 4]) {
            host.sessionState("s1", { usage: usage(used) });
        }

        await settle(2000);

        expect(statePosts()).toHaveLength(1);
        expect(statePosts()[0]?.post.events[0]).toMatchObject({ usage: usage(4) });
    });

    it("posts the agent's commands once, with the newest list, alongside a usage report", async () => {
        const host = poster();

        await open(host);
        const observedAt = clock;

        host.sessionState("s1", { availableCommands: [{ description: "old", name: "old" }] });
        host.sessionState("s1", { usage: usage(3) });
        host.sessionState("s1", { availableCommands: [{ description: "Compact", name: "compact" }] });
        await settle(2000);

        expect(statePosts()).toHaveLength(1);
        expect(statePosts()[0]?.post.events).toEqual([
            { at: observedAt, availableCommands: [{ description: "Compact", name: "compact" }], kind: "session_state", seq: expect.any(Number), usage: usage(3) },
        ]);

        await settle(30_000);

        expect(statePosts()).toHaveLength(1);
    });

    it("drops a report for a session that is local only, and never posts it", async () => {
        paired = undefined;
        const host = poster();

        host.sessionOpened("s1", INFO);
        host.sessionState("s1", { usage: usage(7) });
        await settle(2000);
        paired = "dev1";
        await settle(2000);

        expect(statePosts()).toEqual([]);
    });

    it("re-signs a retry with a fresh issuedAt and keeps the newer value that arrived meanwhile", async () => {
        const host = poster();

        await open(host);
        backend.failNext.push("network");
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        expect(statePosts()).toHaveLength(1);

        clock += 1000;
        host.sessionState("s1", { usage: usage(11) });
        await settle(30_000);

        const sent = statePosts();

        expect(sent).toHaveLength(2);
        expect(sent[1]?.post.events[0]).toMatchObject({ usage: usage(11) });
        expect(sent[1]?.post.issuedAt).toBeGreaterThan(sent[0]?.post.issuedAt ?? 0);
    });

    it("keeps the cost reported earlier when a later usage report in the same window leaves it out", async () => {
        const host = poster();

        await open(host);
        const cost = { amount: 0.4, currency: "USD" };

        host.sessionState("s1", { usage: { cost, size: 1000, used: 10 } });
        host.sessionState("s1", { usage: { size: 1000, used: 12 } });
        await settle(2000);

        expect(statePosts()[0]?.post.events[0]).toMatchObject({ usage: { cost, size: 1000, used: 12 } });
    });

    it("keeps the report of a session opened while unpaired, and posts it once the computer is paired", async () => {
        paired = undefined;
        const host = poster();

        host.sessionOpened("s1", INFO);
        host.sessionState("s1", { usage: usage(9) });
        await settle(2000);
        expect(statePosts()).toEqual([]);

        paired = "dev1";
        host.paired();
        await settle(4000);

        expect(statePosts()).toHaveLength(1);
        expect(statePosts()[0]?.post.events[0]).toMatchObject({ usage: usage(9) });
    });

    it("never posts the report of a session that ended before it reached the backend, even once the computer is paired", async () => {
        paired = undefined;
        const host = poster();

        host.sessionOpened("s1", INFO);
        host.sessionState("s1", { usage: usage(9) });
        host.sessionEnded("s1", "closed");
        await settle(2000);

        paired = "dev1";
        host.paired();
        await settle(4000);

        expect(statePosts()).toEqual([]);
    });

    it("posts a fresh report at the debounce, not after a pending retry's long backoff", async () => {
        const host = poster();

        await open(host);
        backend.failNext.push("network");
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        clock += 1000;
        host.sessionState("s1", { usage: usage(11) });
        await settle(2000);

        expect(statePosts()).toHaveLength(2);
        expect(statePosts()[1]?.post.events[0]).toMatchObject({ usage: usage(11) });
    });

    it("does not retry one session's failed report early because another session reported", async () => {
        const host = poster();

        await open(host, "s1");
        await open(host, "s2");
        backend.failNext.push("network");
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        expect(statePosts().map((entry) => entry.post.sessionId)).toEqual(["s1"]);

        // s2 reports while s1 is backing off: s2 is posted at its debounce, s1 waits for its own retry.
        host.sessionState("s2", { usage: usage(20) });
        await settle(2000);
        expect(statePosts().map((entry) => entry.post.sessionId)).toEqual(["s1", "s2"]);

        await settle(30_000);
        expect(statePosts().filter((entry) => entry.post.sessionId === "s1")).toHaveLength(2);
    });

    it("does not post one session's fresh report less than two seconds after its last post, when another session's retry wakes the pass", async () => {
        const host = poster();

        await open(host, "s1");
        await open(host, "s2");
        const t0 = clock;

        // s2's report fails, so its retry is due 30 s after the failed post (at t0 + 32 s).
        backend.failNext.push("network");
        host.sessionState("s2", { usage: usage(5) });
        await settle(2000);

        // s1 posts at t0 + 30.5 s; its next report arrives at t0 + 32 s, just as s2's retry comes due.
        await settle(26_500);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        host.sessionState("s1", { usage: usage(11) });
        await settle(1500);

        // s1's second post waits until two seconds after its first, not at the retry's wake-up.
        const s1Posts = statePosts().filter((entry) => entry.post.sessionId === "s1");

        expect(s1Posts.map((entry) => entry.at - t0)).toEqual([30_500]);

        await settle(500);
        expect(statePosts().filter((entry) => entry.post.sessionId === "s1").map((entry) => entry.at - t0)).toEqual([30_500, 32_500]);
    });

    it("posts a report at its debounce when the desktop clock moved back since the last post, rather than holding it", async () => {
        const host = poster();

        await open(host);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        clock -= 60_000;
        host.sessionState("s1", { usage: usage(11) });
        await settle(2000);

        // The window counts forward from the last post only, so the second report is not held until the clock catches up.
        expect(statePosts()).toHaveLength(2);
        expect(statePosts()[1]?.post.events[0]).toMatchObject({ usage: usage(11) });
    });

    it("sends a fresh report at its debounce when it arrived while the post it follows was failing", async () => {
        const host = poster();
        let release = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let holdFirst = true;
        let failFirst = true;

        backend.gate = (post) => {
            if (holdFirst && (post.events[0] as { kind?: string } | undefined)?.kind === "session_state") {
                holdFirst = false;

                return held;
            }

            return undefined;
        };
        backend.respond = (post) => {
            if (!failFirst || (post.events[0] as { kind?: string } | undefined)?.kind !== "session_state") {
                return undefined;
            }

            failFirst = false;

            return Response.json({ error: "x" }, { status: 503 });
        };

        await open(host);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        // The first post is still in flight when a newer report arrives; it then fails.
        clock += 1000;
        host.sessionState("s1", { usage: usage(11) });
        release();
        backend.gate = undefined;
        await settle(2000);

        // The fresh report goes at its own debounce, not after the failed post's 30 s backoff.
        expect(statePosts()).toHaveLength(2);
        expect(statePosts()[1]?.post.events[0]).toMatchObject({ usage: usage(11) });
    });

    it("gives up on a report the backend keeps refusing, so a session that ended is not retried for ever", async () => {
        const host = poster();

        await open(host);
        backend.respond = (post) => (post.events[0] as { kind?: string } | undefined)?.kind === "session_state" ? Response.json({ error: "x" }, { status: 503 }) : undefined;
        host.sessionState("s1", { usage: usage(10) });
        await settleInSteps(10 * 60_000);

        expect(statePosts()).toHaveLength(MAX_STATE_ATTEMPTS);

        await settleInSteps(60 * 60_000);

        expect(statePosts()).toHaveLength(MAX_STATE_ATTEMPTS);
    });

    it("sends the options of a dropped report with the session's next report, since the agent sends options only on change", async () => {
        const host = poster();
        const option = { category: "model", choices: [{ name: "Fast", value: "fast" }], currentValue: "fast", id: "model", name: "Model" };
        let failing = true;

        await open(host);
        backend.respond = (post) => {
            if (failing && (post.events[0] as { kind?: string } | undefined)?.kind === "session_state") {
                return Response.json({ error: "x" }, { status: 503 });
            }

            return undefined;
        };
        host.sessionState("s1", { configOptions: [option], usage: usage(10) });
        await settleInSteps(10 * 60_000);

        expect(statePosts()).toHaveLength(MAX_STATE_ATTEMPTS);

        failing = false;
        host.sessionState("s1", { usage: usage(12) });
        await settle(2000);

        expect(statePosts().at(-1)?.post.events[0]).toMatchObject({ configOptions: [option], usage: usage(12) });
    });

    it("sends the command list of a dropped report with the session's next report, since the agent sends it once at its start", async () => {
        const host = poster();
        const commands = [{ description: "Compact the context", name: "compact" }];
        let failing = true;

        await open(host);
        backend.respond = (post) => {
            if (failing && (post.events[0] as { kind?: string } | undefined)?.kind === "session_state") {
                return Response.json({ error: "x" }, { status: 503 });
            }

            return undefined;
        };
        host.sessionState("s1", { availableCommands: commands, usage: usage(10) });
        await settleInSteps(10 * 60_000);

        expect(statePosts()).toHaveLength(MAX_STATE_ATTEMPTS);

        failing = false;
        host.sessionState("s1", { usage: usage(12) });
        await settle(2000);

        expect(statePosts().at(-1)?.post.events[0]).toMatchObject({ availableCommands: commands, usage: usage(12) });
    });

    it("forgets the bookkeeping of a session that ended once its last report is posted", async () => {
        const host = poster();

        await open(host);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        host.sessionEnded("s1", "closed");
        await settle(2000);

        // The per-session maps are private: read them to see that nothing is left for the ended session.
        const bookkeeping = host as unknown as Record<"heldOptions" | "stateAttempts" | "stateRetryAt" | "stateSentAt", Map<string, unknown>>;

        expect(bookkeeping.stateSentAt.has("s1")).toBe(false);
        expect(bookkeeping.stateAttempts.has("s1")).toBe(false);
        expect(bookkeeping.stateRetryAt.has("s1")).toBe(false);
        expect(bookkeeping.heldOptions.has("s1")).toBe(false);
    });

    it("retries a failed report with what was observed, under a fresh issuedAt, when nothing newer is reported", async () => {
        const host = poster();

        await open(host);
        backend.failNext.push("network");
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        const [first] = statePosts();

        await settle(30_000);
        const retried = statePosts()[1];

        expect(statePosts()).toHaveLength(2);
        expect(retried?.post.events).toEqual(first?.post.events);
        // A retry is signed afresh: an old issuedAt fails the backend's freshness check after an outage.
        expect(retried?.post.issuedAt).toBeGreaterThan(first?.post.issuedAt ?? 0);
    });

    it("posts the options the agent offers with the usage, keeping the newest of each", async () => {
        const host = poster();
        const option = (currentValue: string) => {
            return { category: "model", choices: [{ name: "Fast", value: "fast" }, { name: "Deep", value: "deep" }], currentValue, id: "model", name: "Model" };
        };
        const modes = { available: [{ id: "ask", name: "Ask" }], current: "ask" };

        await open(host);

        const observed = clock;

        host.sessionState("s1", { configOptions: [option("fast")], usage: usage(1) });
        host.sessionState("s1", { configOptions: [option("deep")] });
        host.sessionState("s1", { modes });
        await settle(2000);

        expect(statePosts()).toHaveLength(1);
        expect(statePosts()[0]?.post.events).toEqual([{ at: observed, configOptions: [option("deep")], kind: "session_state", modes, seq: expect.any(Number), usage: usage(1) }]);
    });

    it("retries the newer observation when the clock moved back while a failed send was in flight", async () => {
        const host = poster();

        await open(host);

        // The first report's post is held in flight for ten seconds, then answered with a failure.
        let held = false;
        let refused = false;

        backend.gate = (post) => {
            if (!held && (post.events[0] as { kind?: string } | undefined)?.kind === "session_state") {
                held = true;

                return new Promise<void>((resolve) => {
                    setTimeout(resolve, 10_000);
                });
            }

            return undefined;
        };
        backend.respond = (post) => {
            if (!refused && (post.events[0] as { kind?: string } | undefined)?.kind === "session_state") {
                refused = true;

                return Response.json({ error: "x" }, { status: 500 });
            }

            return undefined;
        };

        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        // The newer observation is made after the clock moved back: its time is earlier than the failed report's.
        clock -= 60_000;
        host.sessionState("s1", { usage: usage(11) });
        await settle(2000);

        // The held post is answered with the failure, then the retry goes out.
        await settleInSteps(40_000);

        // The retry carries the newer observation (the later sequence number), not the failed older one.
        expect(statePosts().at(-1)?.post.events[0]).toMatchObject({ usage: usage(11) });
    });

    it("does not post a report whose values the backend already holds, and posts a changed value", async () => {
        const host = poster();

        await open(host);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        // The same usage again is not written: the backend would only rewrite its row to record the same values.
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        host.sessionState("s1", { usage: usage(11) });
        await settle(2000);
        expect(statePosts()).toHaveLength(2);
    });

    it("drops a report the backend refuses, and the session keeps going", async () => {
        const host = poster();

        await open(host);
        backend.failNext.push(400);
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        expect(statePosts()).toHaveLength(1);

        host.sessionState("s1", { usage: usage(12) });
        await settle(2000);

        expect(statePosts()).toHaveLength(2);
        expect(statePosts()[1]?.post.events[0]).toMatchObject({ usage: usage(12) });
    });

    it("keeps the options of a report the backend refuses, and sends them with the session's next report", async () => {
        const host = poster();
        const option = { category: "model", choices: [{ name: "Fast", value: "fast" }], currentValue: "fast", id: "model", name: "Model" };

        await open(host);
        backend.failNext.push(400);
        host.sessionState("s1", { configOptions: [option] });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        // The agent sends its options only on change, so the usage that follows must still carry them.
        host.sessionState("s1", { usage: usage(12) });
        await settle(2000);

        expect(statePosts().at(-1)?.post.events[0]).toMatchObject({ configOptions: [option], usage: usage(12) });
    });

    it("sends held options when the next usage repeats a value from a refused report, since the backend never stored that refused value", async () => {
        const host = poster();
        const option = { category: "model", choices: [{ name: "Fast", value: "fast" }], currentValue: "fast", id: "model", name: "Model" };

        await open(host);
        backend.failNext.push(400);
        host.sessionState("s1", { configOptions: [option], usage: usage(10) });
        await settle(2000);
        expect(statePosts()).toHaveLength(1);

        // The same usage as the refused report: the backend does not hold it, so this report is not a repeat and goes out with the options.
        host.sessionState("s1", { usage: usage(10) });
        await settle(2000);

        expect(statePosts()).toHaveLength(2);
        expect(statePosts()[1]?.post.events[0]).toMatchObject({ configOptions: [option], usage: usage(10) });
    });

    it("does not keep the options a second refusal refuses, so they cannot hold back the usage after them", async () => {
        const host = poster();
        const option = { category: "model", choices: [{ name: "Fast", value: "fast" }], currentValue: "fast", id: "model", name: "Model" };

        await open(host);
        backend.failNext.push(400, 400);
        host.sessionState("s1", { configOptions: [option] });
        await settle(2000);
        host.sessionState("s1", { usage: usage(12) });
        await settle(2000);
        expect(statePosts()).toHaveLength(2);

        host.sessionState("s1", { usage: usage(13) });
        await settle(2000);

        const last = statePosts().at(-1)?.post.events[0];

        expect(last).toMatchObject({ usage: usage(13) });
        expect(last).not.toHaveProperty("configOptions");
    });
});

describe("a retry that finds a newer report waiting", () => {
    it("orders the two by their sequence numbers when the clock moved back, so the later observation's usage wins", () => {
        // The failed report was observed first (seq 1) but stamped later: the clock moved back before the waiting one.
        const failed = { at: 2000, seq: 1, usage: { size: 10, used: 1 } };
        const waiting = { at: 1000, seq: 2, usage: { size: 10, used: 2 } };

        expect(newerPending(failed, waiting)).toEqual({ at: 1000, seq: 2, usage: { size: 10, used: 2 } });
    });

    it("keeps the cost of a failed send when the newer report carries only counts", () => {
        const cost = { amount: 0.4, currency: "USD" };
        const failed = { at: 1000, seq: 1, usage: { cost, size: 10, used: 1 } };
        const waiting = { at: 2000, seq: 2, usage: { size: 10, used: 2 } };

        expect(newerPending(failed, waiting)).toEqual({ at: 2000, seq: 2, usage: { cost, size: 10, used: 2 } });
    });

    it("takes back an estimate that no longer holds, and never the agent's own cost", () => {
        const estimate = { amount: 0.4, currency: "USD", estimated: true as const };
        const own = { amount: 0.4, currency: "USD" };
        const waiting = { at: 2000, seq: 2, usage: { noEstimate: true as const, size: 10, used: 2 } };

        expect(newerPending({ at: 1000, seq: 1, usage: { cost: estimate, size: 10, used: 1 } }, waiting)).toEqual(waiting);
        expect(newerPending({ at: 1000, seq: 1, usage: { cost: own, size: 10, used: 1 } }, waiting)).toEqual({ at: 2000, seq: 2, usage: { cost: own, size: 10, used: 2 } });
        // A later report without a cost still says so, and a new estimate ends it.
        expect(newerPending(waiting, { at: 3000, seq: 3, usage: { size: 10, used: 3 } }).usage).toEqual({ noEstimate: true, size: 10, used: 3 });
        expect(newerPending(waiting, { at: 3000, seq: 3, usage: { cost: estimate, size: 10, used: 3 } }).usage).toEqual({ cost: estimate, size: 10, used: 3 });
    });

    it("keeps the newer observation for each field when the older send failed last", () => {
        const failed = { at: 1000, seq: 1, usage: { size: 10, used: 1 } };
        const waiting = { at: 2000, seq: 2, usage: { size: 10, used: 2 } };

        expect(newerPending(failed, waiting)).toEqual(waiting);
        expect(newerPending(waiting, failed)).toEqual(waiting);
        expect(newerPending(failed, undefined)).toEqual(failed);
    });
});

describe("asking whether a fork of a session's chat is being copied", () => {
    interface Asked {
        init: RequestInit | undefined;
        question: Record<string, unknown>;
        signature: string;
        url: string;
    }

    /** A stand-in for `POST /hosts/fork-hold`: records every question and answers as `answer` says. */
    const asker = (answer: (question: Record<string, unknown>) => Response | Promise<Response>) => {
        const questions: Asked[] = [];
        const fetcher = async (url: URL | string, init?: RequestInit): Promise<Response> => {
            const { payload, signature } = JSON.parse(String(init?.body)) as { payload: string; signature: string };
            const question = JSON.parse(payload) as Record<string, unknown>;

            questions.push({ init, question, signature, url: String(url) });

            return await answer(question);
        };

        return { fetcher: fetcher as typeof fetch, questions };
    };

    /** A poster with one session that has a chat on the backend. */
    const withChat = (fetcher: typeof fetch) => {
        const host = poster(undefined, fetcher);

        host.sessionOpened("s1", INFO, "thread-1");

        return host;
    };

    it("says a chat is held while the backend says a fork of it is pending, and sends the question signed, to the fork-hold route", async () => {
        const { fetcher, questions } = asker(() => Response.json({ pending: true }));
        const host = withChat(fetcher);

        await expect(host.forkHold("s1")).resolves.toBe("held");

        // The open the session link posts goes to the same stand-in: only the hold question is the one under test.
        const question = questions.find((asked) => asked.question.check === "fork_hold");

        expect(question).toMatchObject({
            question: { check: "fork_hold", deviceId: "dev1", kind: "turn", sessionId: "s1", v: 1 },
            signature: expect.stringMatching(SIGNED),
            url: "https://backend.test/hosts/fork-hold",
        });
        expect(question?.init?.redirect).toBe("error");
    });

    it("says a chat is clear when the backend says none is pending", async () => {
        const { fetcher } = asker(() => Response.json({ pending: false }));

        await expect(withChat(fetcher).forkHold("s1")).resolves.toBe("clear");
    });

    it("hands the pending handoff of a clear answer to the prompt, and nothing when the answer has none", async () => {
        const handoff = asker(() => Response.json({ pending: false, pendingHandoff: { text: "Earlier: a question" }, reservationId: "res-1" }));
        const plain = asker(() => Response.json({ pending: false, reservationId: "res-1" }));

        await expect(withChat(handoff.fetcher).forkHold("s1")).resolves.toMatchObject({ hold: "clear", pendingHandoff: { text: "Earlier: a question" } });
        await expect(withChat(plain.fetcher).forkHold("s1")).resolves.not.toHaveProperty("pendingHandoff");

        const ofKey = asker(() => Response.json({ pending: false, pendingHandoff: { keyWords: true, text: "Earlier: a question" }, reservationId: "res-1" }));

        await expect(withChat(ofKey.fetcher).forkHold("s1")).resolves.toMatchObject({ pendingHandoff: { keyWords: true, text: "Earlier: a question" } });
    });

    it("fails closed on a pending handoff it cannot use: not text, empty, too long, or with no reservation to hold the chat", async () => {
        const bodies: Record<string, unknown>[] = [
            { pending: false, pendingHandoff: "text", reservationId: "res-1" },
            { pending: false, pendingHandoff: { text: 5 }, reservationId: "res-1" },
            { pending: false, pendingHandoff: { text: "" }, reservationId: "res-1" },
            { pending: false, pendingHandoff: { text: "x".repeat(100_001) }, reservationId: "res-1" },
            { pending: false, pendingHandoff: { text: "Earlier" } },
        ];

        for (const body of bodies) {
            const { fetcher } = asker(() => Response.json(body));

            // eslint-disable-next-line no-await-in-loop -- one after another
            await expect(withChat(fetcher).forkHold("s1")).resolves.toBe("unreachable");
        }
    });

    it("hands back the reservation a clear answer made, and gives it back signed to the same route", async () => {
        const { fetcher, questions } = asker(() => Response.json({ pending: false, reservationId: "res-1" }));
        const answer = await withChat(fetcher).forkHold("s1");

        expect(answer).toMatchObject({ hold: "clear", release: expect.any(Function) });
        expect(questions.filter((asked) => asked.question.check === "fork_release")).toEqual([]);

        await (answer as { release: () => Promise<void> }).release();

        const release = questions.find((asked) => asked.question.check === "fork_release");

        expect(release).toMatchObject({
            question: { check: "fork_release", deviceId: "dev1", kind: "turn", reservationId: "res-1", sessionId: "s1", v: 1 },
            signature: expect.stringMatching(SIGNED),
            url: "https://backend.test/hosts/fork-hold",
        });
        expect(release?.init?.redirect).toBe("error");
    });

    it("renews a reservation signed, to the same route, and tells a refusal from no answer", async () => {
        let renewAnswer: () => Response = () => Response.json({ renewed: true });
        const { fetcher, questions } = asker((question) =>
            question.check === "fork_renew" ? renewAnswer() : Response.json({ pending: false, reservationId: "res-1" }),
        );
        const answer = (await withChat(fetcher).forkHold("s1")) as { renew: () => Promise<string> };

        await expect(answer.renew()).resolves.toBe("renewed");

        const renewal = questions.find((asked) => asked.question.check === "fork_renew");

        expect(renewal).toMatchObject({
            question: { check: "fork_renew", deviceId: "dev1", kind: "turn", reservationId: "res-1", sessionId: "s1", v: 1 },
            signature: expect.stringMatching(SIGNED),
            url: "https://backend.test/hosts/fork-hold",
        });
        expect(renewal?.init?.redirect).toBe("error");

        // Only the backend's own word that the reservation is gone is a refusal.
        renewAnswer = () => Response.json({ renewed: false });
        await expect(answer.renew()).resolves.toBe("refused");

        // Anything else is no answer: a refusal status, a body that is not the answer, a request that fails.
        for (const unanswered of [() => Response.json({ error: "rate_limited" }, { status: 429 }), () => Response.json({ renewed: "yes" }), () => new Response("not json")]) {
            renewAnswer = unanswered;
            // eslint-disable-next-line no-await-in-loop -- one after another
            await expect(answer.renew()).resolves.toBe("unreachable");
        }

        renewAnswer = () => {
            throw new Error("socket hang up");
        };
        await expect(answer.renew()).resolves.toBe("unreachable");
    });

    it("never fails on a release the backend does not answer", async () => {
        let released = false;
        const { fetcher } = asker((question) => {
            if (question.check === "fork_release") {
                released = true;

                throw new Error("socket hang up");
            }

            return Response.json({ pending: false, reservationId: "res-1" });
        });
        const answer = (await withChat(fetcher).forkHold("s1")) as { release: () => Promise<void> };

        await expect(answer.release()).resolves.toBeUndefined();
        expect(released).toBe(true);
    });

    /** A release's answer whose body is never read: it records a cancel, and `cancel` may fail as a broken stream's does. */
    const unreadBody = (cancel: () => Promise<void>): Response => ({ body: { cancel }, status: 200 }) as unknown as Response;

    it("cancels the body of a release's response unread, so its connection is not kept until garbage collection", async () => {
        let bodyCancelled = false;
        const { fetcher } = asker((question) =>
            question.check === "fork_release"
                ? unreadBody(async () => {
                      bodyCancelled = true;
                  })
                : Response.json({ pending: false, reservationId: "res-1" }),
        );
        const answer = (await withChat(fetcher).forkHold("s1")) as { release: () => Promise<void> };

        await expect(answer.release()).resolves.toBeUndefined();
        expect(bodyCancelled).toBe(true);
    });

    it("still resolves a release whose body cannot be cancelled", async () => {
        const { fetcher } = asker((question) =>
            question.check === "fork_release"
                ? unreadBody(async () => {
                      throw new Error("the stream is broken");
                  })
                : Response.json({ pending: false, reservationId: "res-1" }),
        );
        const answer = (await withChat(fetcher).forkHold("s1")) as { release: () => Promise<void> };

        await expect(answer.release()).resolves.toBeUndefined();
    });

    it("is plainly clear when the answer carries no reservation, as an older backend's does, and says held without one", async () => {
        const { fetcher } = asker(() => Response.json({ pending: false, reservationId: "" }));
        const held = asker(() => Response.json({ pending: true, reservationId: "res-1" }));

        await expect(withChat(fetcher).forkHold("s1")).resolves.toBe("clear");
        await expect(withChat(held.fetcher).forkHold("s1")).resolves.toBe("held");
    });

    it("is not an answer when the backend refuses, fails, is unreachable, or says something else", async () => {
        for (const answer of [
            () => Response.json({ error: "refused" }, { status: 403 }),
            () => Response.json({ error: "unauthorized" }, { status: 401 }),
            () => Response.json({ error: "rate_limited" }, { status: 429 }),
            () => new Response("<html>bad gateway</html>", { status: 502 }),
            () => Response.json({ pending: false }, { status: 500 }),
            () => Response.json({ pending: "no" }),
            () => Response.json({}),
            () => new Response("not json", { status: 200 }),
            () => {
                throw new Error("socket hang up");
            },
        ]) {
            const { fetcher } = asker(answer);

            // eslint-disable-next-line no-await-in-loop -- each case is its own poster
            await expect(withChat(fetcher).forkHold("s1")).resolves.toBe("unreachable");
        }
    });

    it("cancels the body of a hold answer that is not a 200 unread, and is still unreachable when that cancel fails", async () => {
        for (const cancelFails of [false, true]) {
            let cancels = 0;
            const { fetcher } = asker(
                () =>
                    ({
                        body: {
                            cancel: async () => {
                                cancels += 1;

                                if (cancelFails) {
                                    throw new Error("the stream is broken");
                                }
                            },
                        },
                        status: 502,
                    }) as unknown as Response,
            );

            // eslint-disable-next-line no-await-in-loop -- each case is its own poster
            await expect(withChat(fetcher).forkHold("s1")).resolves.toBe("unreachable");
            expect(cancels).toBe(1);
        }
    });

    it("counts a 401 to its question as nothing against the revoked-device streak", async () => {
        const { fetcher } = asker(() => Response.json({ error: "unauthorized" }, { status: 401 }));
        const host = withChat(fetcher);

        // Ten refusals over three minutes: enough, if they counted, for the poster to decide its device was removed and stop posting.
        for (let index = 0; index < 10; index += 1) {
            clock += 20_000;
            // eslint-disable-next-line no-await-in-loop -- one after another, as a person sends
            await expect(host.forkHold("s1")).resolves.toBe("unreachable");
        }

        expect(logs.filter((line) => line.includes("no longer accepts"))).toEqual([]);
    });

    it("asks about a session whose open is not answered yet: the backend may already have its chat", async () => {
        const { fetcher, questions } = asker(() => Response.json({ pending: true }));
        const host = poster(undefined, fetcher);

        // Opened locally and paired: the open has gone out, and its answer may have been lost after the backend committed it.
        host.sessionOpened("local", INFO);

        await expect(host.forkHold("local")).resolves.toBe("held");
        expect(questions.filter((asked) => asked.question.check === "fork_hold")).toMatchObject([{ question: { sessionId: "local" } }]);
    });

    it("asks nothing, and says clear, for a session that is not on this computer, or while the computer is not paired", async () => {
        const { fetcher, questions } = asker(() => Response.json({ pending: true }));
        const host = poster(undefined, fetcher);

        host.sessionOpened("local", INFO);

        await expect(host.forkHold("nobody")).resolves.toBe("clear");
        expect(questions.filter((asked) => asked.question.check === "fork_hold")).toEqual([]);

        paired = undefined;

        await expect(host.forkHold("local")).resolves.toBe("clear");
        expect(questions.filter((asked) => asked.question.check === "fork_hold")).toEqual([]);
    });
});

describe("when the backend has recorded a turn's start", () => {
    it("stays pending until the post that carries it is answered, and resolves at once for a turn that is not posted", async () => {
        const host = poster();

        await open(host);

        let answer: (() => void) | undefined;

        // The turn's first post is held in the air.
        backend.gate = async (post) => {
            if (post.events.some((event) => event.kind === "turn_start")) {
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    answer = resolve;
                });
            }
        };

        host.turnStarted("s1", "t1", "draw");

        let recorded = false;
        const waiting = (async (): Promise<void> => {
            await host.turnStartPosted("t1");
            recorded = true;
        })();

        await settle(1000);
        expect(answer).toBeDefined();
        expect(recorded).toBe(false);

        answer?.();
        await waiting;
        expect(recorded).toBe(true);

        // A turn with no channel (the session is not posted, or the turn is over) has nothing to wait for.
        await expect(host.turnStartPosted("no-such-turn")).resolves.toBeUndefined();
    });
});

describe("telling the backend a worktree could not be made", () => {
    it("posts one turn-less worktree_failed for the session, signed, with the phrase and nothing else", async () => {
        const host = poster();

        await host.worktreeFailed("s1", "git could not make or read the worktree");

        const [post] = backend.posts;

        expect(post?.post).toMatchObject({ deviceId: "dev1", events: [{ kind: "worktree_failed", reason: "git could not make or read the worktree" }], kind: "turn", sessionId: "s1", v: 1 });
        expect(post?.post.threadId).toBeUndefined();
        expect(post?.post.turnId).toBeUndefined();
        expect(post?.signature).toMatch(SIGNED);
        expect(backend.redirects).toEqual(["error"]);
    });

    it("tries again after a failed post, a few times, and then lets it go without throwing", async () => {
        const host = poster();

        backend.failNext = ["network", 500, "network", "network"];

        const done = host.worktreeFailed("s1", "git could not make or read the worktree");

        await settle(60_000);
        await done;

        // Three tries; the fourth failure was never made.
        expect(backend.posts).toHaveLength(3);
    });

    it("stops after the backend answers, also when it refuses", async () => {
        const host = poster();

        backend.respond = () => Response.json({ outcome: "refused" }, { status: 403 });
        await host.worktreeFailed("s1", "git could not make or read the worktree");

        expect(backend.posts).toHaveLength(1);
    });

    it("posts nothing while the computer is not paired", async () => {
        paired = undefined;

        await poster().worktreeFailed("s1", "git could not make or read the worktree");

        expect(backend.posts).toEqual([]);
    });
});

describe("telling the backend the agent is signed out", () => {
    it("posts one turn-less start_failed with the fixed code and nothing the agent said", async () => {
        await poster().agentSignedOut("s1");

        const [post] = backend.posts;

        expect(post?.post).toMatchObject({ deviceId: "dev1", events: [{ code: "agent_signed_out", kind: "start_failed" }], kind: "turn", sessionId: "s1", v: 1 });
        expect(post?.post.threadId).toBeUndefined();
        expect(post?.signature).toMatch(SIGNED);
    });

    it("posts a project nobody trusts there the same way, with its own code", async () => {
        await poster().projectUntrusted("s1");

        expect(backend.posts[0]?.post).toMatchObject({ events: [{ code: "project_untrusted", kind: "start_failed" }], kind: "turn", sessionId: "s1" });
    });

    it("posts nothing while the computer is not paired", async () => {
        paired = undefined;

        await poster().agentSignedOut("s1");

        expect(backend.posts).toEqual([]);
    });
});

describe("an idle session whose chat is gone", () => {
    const checks = () => backend.posts.filter(({ post }) => post.check === true).map(({ post }) => post.sessionId);

    it("is asked about while it is idle, and ended only on a clear yes", async () => {
        const host = poster();
        const answers: (Response | undefined)[] = [
            Response.json({ ended: false, next: 0 }),
            // A backend that does not know the question refuses it; that and an unreachable one say nothing about the chat.
            Response.json({ error: "refused" }, { status: 403 }),
            Response.json({ error: "x" }, { status: 502 }),
            Response.json({ ended: true, next: 0 }),
        ];

        await open(host);
        backend.respond = (post) => (post.check === true ? answers.shift() : undefined);

        for (let asked = 1; asked <= 4; asked += 1) {
            expect(over).toEqual([]);
            // eslint-disable-next-line no-await-in-loop -- each question must be answered before the next
            await host.checkSessions();
            expect(checks()).toHaveLength(asked);
        }

        expect(over).toEqual(["s1"]);
    });

    it("is asked about while its agent still loads a saved session, before it opened, and ended when the person stopped the load", async () => {
        const host = poster();

        host.sessionLoading("s1");
        await settle();

        expect(checks()).toEqual(["s1"]);
        expect(over).toEqual([]);

        backend.respond = (post) => (post.check === true ? Response.json({ ended: true, next: 0 }) : undefined);
        host.sessionLoading("s1");
        await settle();

        expect(over).toEqual(["s1"]);

        paired = undefined;
        host.sessionLoading("s1");
        await settle();

        expect(checks()).toHaveLength(2);
    });

    it("is not asked about while a turn runs, while unpaired, or once it ended", async () => {
        const host = poster();

        await open(host);
        host.turnStarted("s1", "t1", "go");
        await settle();
        await host.checkSessions();
        paired = undefined;
        host.turnEnded("s1", "t1", "end_turn");
        await host.checkSessions();
        paired = "dev1";
        await settleInSteps(2000, 500);
        host.sessionEnded("s1", "closed");
        await settle();
        await host.checkSessions();

        expect(checks()).toEqual([]);
    });
});

const closesPosted = () => backend.posts.filter(({ post }) => post.close === true);
const reasonsPosted = () => closesPosted().map(({ post }) => (post as { reason?: string }).reason);

const sessionsOnDisk = async (): Promise<unknown> => {
    try {
        return ((await runningTurns()) as { sessions: unknown }).sessions;
    } catch {
        // Nothing was ever written: no session is owed.
        return [];
    }
};

describe("a session the backend can know of is owed its close", () => {
    /** Opens a session whose `session_open` is answered only when the test says so. */
    const openSlowly = async (host: HostPoster, threadId?: string) => {
        let answer = (): void => {};

        backend.gate = (post) =>
            post.events.some((event) => event.kind === "session_open")
                ? // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
                  new Promise<void>((resolve) => {
                      answer = resolve;
                  })
                : undefined;
        host.sessionOpened("s1", INFO, threadId);
        await settle();

        return async () => {
            answer();
            await settle(POST_INTERVAL_MS);
            await host.persisted();
        };
    };

    it.each([undefined, "thread-7"])("is written down as its open leaves, before the backend has answered (thread %s)", async (threadId) => {
        const host = poster();

        await openSlowly(host, threadId);
        await host.persisted();

        expect(await sessionsOnDisk()).toEqual([{ deviceId: "dev1", end: "app_stopped", sessionId: "s1" }]);
    });

    it("is not written down while the computer is not paired", async () => {
        paired = undefined;

        const host = poster();

        await open(host);
        await host.persisted();

        expect(await sessionsOnDisk()).toEqual([]);
    });

    it.each([
        ["closed", undefined],
        ["agent_ended", "app_stopped"],
        ["stop_unanswered", "stop_unanswered"],
    ] as const)("that ended as %s is closed with the word %s, also while its open was not answered, and forgotten then", async (end, reason) => {
        const host = poster();

        await open(host);
        host.sessionEnded("s1", end);
        await settle(POST_INTERVAL_MS);

        const slow = poster();
        const answerOpen = await openSlowly(slow);

        slow.sessionEnded("s1", end);
        await answerOpen();
        await host.persisted();

        expect(reasonsPosted()).toEqual([reason, reason]);
        expect(await sessionsOnDisk()).toEqual([]);
    });

    it("is closed with how it ended when the answer to its open was lost", async () => {
        const host = poster();

        backend.failNext = ["network"];
        await open(host);
        host.sessionEnded("s1", "stop_unanswered");
        await settle(POST_INTERVAL_MS);

        expect(reasonsPosted()).toEqual(["stop_unanswered"]);
    });

    it("keeps how it ended while its close is not answered, also when its open is answered between the end and a quit", async () => {
        const host = poster();
        const answerOpen = await openSlowly(host);

        host.sessionEnded("s1", "closed");
        backend.failNext = [503, 503, 503];
        await answerOpen();
        host.stop();

        expect(await sessionsOnDisk()).toEqual([{ deviceId: "dev1", end: "closed", sessionId: "s1" }]);
    });

    it("is closed plainly after its last turn when it was closed on purpose before its open was answered", async () => {
        const host = poster();
        const answerOpen = await openSlowly(host, "thread-1");

        host.turnStarted("s1", "t1", "go");
        host.sessionEnded("s1", "closed");
        await answerOpen();
        expect(closesPosted()).toHaveLength(0);

        host.turnEnded("s1", "t1", "end_turn");
        await settle(POST_INTERVAL_MS);
        await settle(POST_INTERVAL_MS);

        expect(reasonsPosted()).toEqual([undefined]);
    });

    it("is closed when the backend started it and refused its open", async () => {
        const host = poster();

        backend.failNext = [403];
        host.sessionOpened("s1", INFO, "thread-1");
        await settle();
        host.sessionEnded("s1", "closed");
        await settle(POST_INTERVAL_MS);

        expect(closesPosted()).toHaveLength(1);
    });

    it("does not take an agent's exit that follows a quit for the end of its session", async () => {
        const host = poster();

        await open(host);
        // The quit kills the agents, then stops the poster; the exit the killed agent reports comes after.
        host.stop();
        host.sessionEnded("s1", "closed");
        await host.persisted();

        expect(await sessionsOnDisk()).toEqual([{ deviceId: "dev1", end: "app_stopped", sessionId: "s1" }]);
    });
});

describe("a session an earlier run left behind", () => {
    const LEFT = { deviceId: "dev1", end: "app_stopped", sessionId: "gone" };

    /** A start of the app that finds this in the file, up to where the commands are replayed. */
    const startWith = async (sessions: unknown[], turns: unknown[] = []) => {
        await writeFile(path.join(scratch, "acp-host-turns.json"), JSON.stringify({ sessions, turns }));

        const host = poster();
        const leftovers = await host.readLeftovers();

        return {
            host,
            /** The rest of the start. */
            recover: async () => {
                await host.recover(leftovers);
                await settle();
                await host.persisted();
            },
        };
    };

    it("is lost as soon as the file is read, and stays so after its close was answered", async () => {
        const { host, recover } = await startWith([LEFT]);

        expect(host.isLost("gone")).toBe(true);
        expect(host.isLost("another")).toBe(false);

        await recover();

        expect(await sessionsOnDisk()).toEqual([]);
        expect(host.isLost("gone")).toBe(true);
    });

    it("is posted for a start called off before its agent, which never had a record", async () => {
        const host = poster();

        host.startCalledOff("web-1");

        await vi.waitFor(() => expect(closesPosted()[0]?.post).toMatchObject({ close: true, deviceId: "dev1", events: [], sessionId: "web-1" }));
        // Not a person's close, so nothing says the chat ended for good.
        expect(reasonsPosted()).toEqual(["app_stopped"]);
    });

    it.each([
        ["app_stopped", "app_stopped"],
        ["agent_ended", "app_stopped"],
        ["stop_unanswered", "stop_unanswered"],
        ["closed", undefined],
    ])("is closed, when its record says %s, with the word %s", async (end, reason) => {
        const { recover } = await startWith([{ ...LEFT, end }]);

        await recover();

        expect(closesPosted()[0]?.post).toMatchObject({ close: true, deviceId: "dev1", events: [], sessionId: "gone" });
        expect(closesPosted()[0]?.signature).toMatch(SIGNED);
        expect(reasonsPosted()).toEqual([reason]);
    });

    it("is closed again until the backend answers, more rarely after a refusal, and kept on disk meanwhile", async () => {
        const { host, recover } = await startWith([LEFT]);

        // The rule of an organization, before the network it wants is up; a clock that is wrong for a minute.
        backend.failNext = [503, 403, 401, 403];
        await recover();
        await settleInSteps(50_000, 1000);
        await host.persisted();

        expect(closesPosted()).toHaveLength(2);
        expect(await sessionsOnDisk()).toEqual([LEFT]);

        await settleInSteps(240_000, 1000);
        await host.persisted();

        expect(closesPosted()).toHaveLength(5);
        expect(await sessionsOnDisk()).toEqual([]);
    });

    it("is closed after the turn the restart cut off has been ended, also when only that turn names it", async () => {
        backend.chunks.set("t-old", [{ kind: "turn_start", text: "x" }]);

        const { host, recover } = await startWith([], [{ sessionId: "gone", threadId: "thread-9", turnId: "t-old" }]);

        await recover();
        await settle(POST_INTERVAL_MS * 2);
        await host.persisted();

        const endIndex = backend.posts.findIndex(({ post }) => post.events.some((event) => event.kind === "turn_end"));

        expect(endIndex).toBeGreaterThanOrEqual(0);
        expect(reasonsPosted()).toEqual(["app_stopped"]);
        expect(backend.posts.indexOf(closesPosted()[0] as never)).toBeGreaterThan(endIndex);
        expect(await runningTurns()).toEqual({ sessions: [], turns: [] });
    });

    it("is neither lost nor closed while a start runs it again under the same id, and owed a close of its own once it opened", async () => {
        const { host, recover } = await startWith([{ ...LEFT, end: "closed" }]);

        host.startBegins("gone");
        await recover();
        await settleInSteps(120_000);

        expect(host.isLost("gone")).toBe(false);
        expect(await sessionsOnDisk()).toEqual([{ ...LEFT, end: "closed" }]);

        await open(host, "gone");
        await host.persisted();

        expect(closesPosted()).toHaveLength(0);
        expect(await sessionsOnDisk()).toEqual([LEFT]);
    });

    it("is closed after all when that start fails, once the backend has heard why", async () => {
        const { host, recover } = await startWith([LEFT]);

        host.startBegins("gone");
        await recover();
        backend.failNext = [503];
        void host.worktreeFailed("gone", "no space");
        host.startFailed("gone");
        await settle();

        expect(host.isLost("gone")).toBe(true);
        expect(closesPosted()).toHaveLength(0);

        await settle(5000);

        expect(backend.posts.map(({ post }) => (post.close === true ? "close" : post.events[0]?.kind))).toEqual(["worktree_failed", "worktree_failed", "close"]);
    });

    it("is not closed any more when it opens between two tries of its close, nor settled by the answer to one on its way", async () => {
        const { host, recover } = await startWith([LEFT]);

        backend.failNext = [503];
        await recover();
        host.startBegins("gone");
        await open(host, "gone");
        await settleInSteps(120_000);
        expect(closesPosted()).toHaveLength(1);

        const second = await startWith([LEFT]);
        let answer = (): void => {};

        backend.gate = async (post) => {
            if (post.close === true) {
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
                await new Promise<void>((resolve) => {
                    answer = resolve;
                });
            }
        };
        await second.recover();
        await open(second.host, "gone");
        answer();
        await settle();
        await second.host.persisted();

        expect(await sessionsOnDisk()).toEqual([LEFT]);
    });

    it("is dropped, never posted, when the computer is paired to another device now", async () => {
        const { recover } = await startWith([{ ...LEFT, deviceId: "dev-old" }]);

        await recover();

        expect(closesPosted()).toHaveLength(0);
        expect(await sessionsOnDisk()).toEqual([]);
    });

    it("waits for the pairing when the computer is not paired yet, then is closed", async () => {
        paired = undefined;

        const { recover } = await startWith([LEFT]);

        await recover();
        expect(closesPosted()).toHaveLength(0);

        paired = "dev1";
        await settleInSteps(60_000, 1000);

        expect(closesPosted()).toHaveLength(1);
    });
});

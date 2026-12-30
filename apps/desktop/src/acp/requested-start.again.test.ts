/**
 * A start for something nobody typed that the project keeps out only once its agent has answered, while a message the person typed waits for the same session: the session
 * is registered, ends, and is started again under its id. With the real manager, the real poster and a scripted agent.
 */
import { rm } from "node:fs/promises";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { HostPoster } from "./ingest";
import { AcpManager } from "./manager";
import { spawnAgent } from "./process";
import type { RequestedStartDependencies } from "./requested-start";
import { runRequestedStart } from "./requested-start";
import { Scratch } from "./testing/harness";

const COMMAND = { agentKey: "fake", agentLabel: "Fake", folderId: "f1", folderLabel: "repo", folderPath: "", kind: "start" as const, sessionId: "s1", threadId: "t1" };

interface Post {
    close?: boolean;
    events: { kind: string }[];
    firstSeq?: number;
    turnId?: string;
}

let scratch: Scratch;
let host: HostPoster;
let manager: AcpManager;
let posts: Post[];
/** The sessions the core expects, and those it has open (`device-core/src/acp_sessions.rs`). */
let core: { expected: Set<string>; open: Set<string> };

beforeEach(() => {
    scratch = new Scratch();
    posts = [];
    core = { expected: new Set(["s1"]), open: new Set() };
    host = new HostPoster({
        cancelTurn: () => {},
        deviceId: () => "d1",
        endpoint: new URL("https://backend.test/hosts/ingest"),
        fetch: async (_url, init) => {
            const post = JSON.parse((JSON.parse(String(init?.body)) as { payload: string }).payload) as Post;

            posts.push(post);

            return Response.json(post.close === true ? { ended: true, next: 0 } : { ended: false, next: (post.firstSeq ?? 0) + post.events.length, threadId: "t1" });
        },
        log: () => {},
        sessionOver: async () => {},
        sign: () => "sig",
        stateFile: `${scratch.dir}/turns.json`,
    });
    manager = new AcpManager({
        appVersion: "9.9.9",
        hostInfo: () => {
            return { folderId: "f1", folderLabel: "repo" };
        },
        observer: host,
        onChange: () => {},
        openSessions: {
            closed: (id) => {
                core.expected.delete(id);
                core.open.delete(id);
            },
            opened: (id) => {
                if (core.expected.delete(id)) {
                    core.open.add(id);
                }

                return core.open.has(id);
            },
        },
        // Started as an agent that can go without the project's settings, and another answers.
        plan: (_key, folder) => {
            const plan = scratch.plan({}, folder);

            return { ...plan, args: [...plan.args, "claude-agent-acp"] };
        },
        projectAlone: async () => {
            return { ask: [], deny: [], folders: [] };
        },
        projectStanding: async () => "changed",
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });
});

afterEach(async () => {
    manager.killAll();
    host.stop();
    await host.persisted();
    await rm(scratch.dir, { force: true, recursive: true });
});

const start = async (hasTyped: boolean) => {
    const early = { expect: vi.fn(), failed: vi.fn(), holdsTyped: () => hasTyped, opened: vi.fn() };
    const dependencies: RequestedStartDependencies = {
        agentSignedOut: () => {},
        assertStillWanted: () => {},
        early: () => early,
        finished: async () => {},
        folderOf: async () => scratch.work,
        guidanceMayBeHeld: false,
        log: () => {},
        manager: () => manager,
        modelNotTaken: () => {},
        poster: () => host,
        projectUntrusted: vi.fn(),
        startedByOrigin: true,
        unwatched: true,
        worktreeFailed: () => {},
    };

    await runRequestedStart(COMMAND, dependencies);

    return early;
};

it("leaves the session it opens for the person alive: here, on the backend and in the core", async () => {
    // The message waits, so the end of the first session is not told until it is over.
    host.turnHeld("s1", "u1", "hello", "t1");

    const early = await start(true);

    expect(early.opened).toHaveBeenCalledExactlyOnceWith("s1");
    expect(scratch.methods().filter((method) => method === "initialize")).toHaveLength(2);
    expect(core.open.has("s1")).toBe(true);

    const answered = async (turnId: string): Promise<void> => {
        manager.send("s1", "hello", { origin: undefined, turnId });
        await vi.waitFor(() => expect(posts.some((post) => post.turnId === turnId && post.events.some(({ kind }) => kind === "turn_end"))).toBe(true), { timeout: 8000 });
    };

    // What would close it goes out right behind the first turn, so before the second.
    await answered("u1");
    await answered("u2");

    expect(posts.filter(({ close }) => close === true)).toHaveLength(0);
    expect(manager.statusOf("s1")).toBe("idle");
    expect(scratch.violations()).toStrictEqual([]);
});

it("starts none when only what nobody typed waits", async () => {
    const early = await start(false);

    expect(early.failed).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("Choose “Look again”"), { refusal: "project_untrusted" });
    expect(scratch.methods()).not.toContain("session/new");
    expect(manager.statusOf("s1")).toBe("ended");
});

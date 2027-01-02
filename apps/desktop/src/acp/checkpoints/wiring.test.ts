/**
 * The engine, a real `AgentSession` and the restore call's runner together, over a real git and a temp folder: three prompts leave three
 * before/after pairs, the folder is recorded before the agent hears each prompt, and a restore call lists what later prompts changed, puts it back and
 * answers with the closed document. The agent is a transcript player; its "work" is the test writing files while the prompt is open.
 */
import { describe, expect, it } from "vitest";

import type { HostSessionInfo, SessionObserver } from "../ingest";
import type { PermissionGate } from "../permission";
import { AgentSession } from "../session";
import type { World } from "../testing/checkpoint-world";
import { trackedWorlds } from "../testing/checkpoint-world";
import type { MemoryAgent } from "../testing/harness";
import { memoryAgent, readTranscript, transcriptPlayer } from "../testing/harness";
import { folderKey, WorktreeLocks } from "../worktree-locks";
import { RestoreRefused, runRestore } from "./answer";
import type { CheckpointEvent } from "./types";

const world = trackedWorlds();
const PATH_OR_TREE = /\.txt|tree/u;

/** What a refused restore call threw, as a value. */
const thrownBy = async (work: () => Promise<unknown>): Promise<unknown> => {
    try {
        await work();
    } catch (error) {
        return error;
    }

    return undefined;
};

const HOST_INFO: HostSessionInfo = { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "neore" };
const refuse: PermissionGate = {
    ask: async () => {
        return { outcome: "cancelled" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};

interface Posted {
    events: string[];
    states: CheckpointEvent[];
}

/** A session on the world's folder that records its turns, and the agent behind it. */
const openSession = async (made: World, sessionId = "s1", summaries: unknown[] = []) => {
    const posted: Posted = { events: [], states: [] };
    const observer: SessionObserver = {
        checkpoint: (_id, _turn, event) => {
            posted.states.push(event);
            posted.events.push(`checkpoint:${event.state}`);
        },
        permissionRequested: () => {},
        permissionResolved: () => {},
        sessionEnded: () => {},
        sessionOpened: () => {},
        text: () => {},
        thought: () => {},
        tool: () => {},
        turnEnded: (_id, _turn, _reason, _error, extra) => {
            posted.events.push("turn_end");

            if (extra?.summary !== undefined) {
                summaries.push(extra.summary);
            }
        },
        turnStarted: () => {
            posted.events.push("turn_start");
        },
    };
    const agent = memoryAgent();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        checkpoints: {
            afterTurn: async (turnId) => await made.checkpoints.afterTurn(made.root, turnId),
            beforeTurn: async (turn) => await made.checkpoints.beforeTurn(made.root, { ...turn, sessionId }),
            turnFiles: async (turnId, paths, limits) => await made.checkpoints.turnFiles(made.root, turnId, paths, limits),
        },
        folder: made.folder,
        gate: refuse,
        hostInfo: HOST_INFO,
        observer,
        onChange: () => {},
        process: agent.process,
    });
    // The transcript opens its session in `/work`; this one opens in the temp folder.
    const steps = readTranscript("handshake-and-prompt")
        .slice(0, 4)
        .map((step) => ("out" in step && step.out.method === "session/new" ? { out: { ...step.out, params: { cwd: made.folder, mcpServers: [] } } } : step));

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps)]);

    return { agent, posted, session };
};

/** Sends a prompt; once the agent has it, the folder changes as the agent's work would, and the agent answers. */
const prompt = async (agent: MemoryAgent, session: AgentSession, text: string, work: () => void): Promise<void> => {
    const already = agent.written.filter((frame) => frame.method === "session/prompt").length;

    session.send(text);
    await expect.poll(() => agent.written.filter((frame) => frame.method === "session/prompt").length).toBe(already + 1);

    const request = agent.written.findLast((frame) => frame.method === "session/prompt");

    work();
    agent.say({ id: request?.id, result: { stopReason: "end_turn" } });
    await expect.poll(() => session.snapshot().status).toBe("idle");
};

describe("three prompts in a folder whose checkpoints are on", () => {
    it("leaves three before/after pairs, recorded before the agent heard each prompt", async () => {
        const made = world();
        const { agent, posted, session } = await openSession(made);

        made.write("unrelated.txt", "mine\n");

        // The folder as the agent finds it is what `before` holds: the file written in the first turn is not in it.
        await prompt(agent, session, "one", () => made.write("a.txt", "a v1\n"));
        await prompt(agent, session, "two", () => {
            made.write("a.txt", "a v2\n");
            made.write("b.txt", "b\n");
        });
        await prompt(agent, session, "three", () => made.write("c.txt", "c\n"));

        expect(posted.events).toEqual([
            "turn_start", "checkpoint:before", "checkpoint:after", "turn_end",
            "turn_start", "checkpoint:before", "checkpoint:after", "turn_end",
            "turn_start", "checkpoint:before", "checkpoint:after", "turn_end",
        ]);

        const records = await made.checkpoints.list(made.root);

        expect(records).toHaveLength(3);
        expect(records.every((record) => record.before.status === "recorded" && record.after?.status === "recorded")).toBe(true);
        // Ids only on the wire: a random handle, a status and a count, never a tree id or a path.
        expect(posted.states.map((state) => Object.keys(state).toSorted((left, right) => left.localeCompare(right)))).toEqual(
            Array.from({ length: 6 }, () => ["fileCount", "id", "kind", "state", "status"]),
        );
        expect(JSON.stringify(posted.states)).not.toMatch(PATH_OR_TREE);
        expect(posted.states[0]?.id).toBe(posted.states[1]?.id);
        expect(new Set(posted.states.map((state) => state.id)).size).toBe(3);
    });

    it("sends a turn's diff from the recorded files, not from the passage the agent reported", async () => {
        const made = world();
        const summaries: unknown[] = [];
        const { agent, session } = await openSession(made, "s1", summaries);

        made.write("a.txt", "one\ntwo\nthree\n");

        await prompt(agent, session, "one", () => {
            made.write("a.txt", "one\n2\nthree\n");
            agent.say({
                method: "session/update",
                params: {
                    sessionId: "sess_1",
                    update: {
                        content: [{ newText: "2", oldText: "two", path: `${made.folder}/a.txt`, type: "diff" }],
                        kind: "edit",
                        sessionUpdate: "tool_call",
                        status: "completed",
                        toolCallId: "call-1",
                    },
                },
            });
        });

        await expect.poll(() => summaries).toHaveLength(1);
        expect(summaries[0]).toMatchObject({ patch: "--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n" });
    });

    it("answers a dry run with the exact files later prompts changed, an apply with the counts, and puts the files back", async () => {
        const made = world();
        const { agent, posted, session } = await openSession(made);

        made.write("unrelated.txt", "mine\n");
        await prompt(agent, session, "one", () => made.write("a.txt", "a v1\n"));
        await prompt(agent, session, "two", () => {
            made.write("a.txt", "a v2\n");
            made.write("b.txt", "b\n");
        });
        await prompt(agent, session, "three", () => made.write("c.txt", "c\n"));

        const second = posted.states.filter((state) => state.state === "before")[1]?.id as string;
        const dry = JSON.parse(await runRestore(made.checkpoints, made.root, { checkpointId: second, dryRun: true, selected: [] })) as {
            paths: { conflict: boolean; edited: boolean; op: string; path: string }[];
            phrase: string;
            token: string;
        };

        expect(dry.phrase).toBe("planned");
        expect(dry.paths).toEqual([
            { conflict: false, edited: false, op: "restore", path: "a.txt" },
            { conflict: false, edited: false, op: "delete", path: "b.txt" },
            { conflict: false, edited: false, op: "delete", path: "c.txt" },
        ]);

        const applied = JSON.parse(
            await runRestore(made.checkpoints, made.root, { checkpointId: second, dryRun: false, planToken: dry.token, selected: dry.paths.map((_row, index) => index) }),
        ) as Record<string, unknown>;

        expect(applied).toEqual({ counts: { restored: 3, skipped: 0 }, phrase: "restored" });
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });
    });

    it("refuses a restore with a fixed phrase while a session of the root takes a turn", async () => {
        const made = world();
        const { agent, posted, session } = await openSession(made);

        await prompt(agent, session, "one", () => made.write("a.txt", "a\n"));

        const first = posted.states[0]?.id as string;

        made.set.busy = true;

        const refusal = await thrownBy(async () => await runRestore(made.checkpoints, made.root, { checkpointId: first, dryRun: true, selected: [] }));

        expect(refusal).toEqual(new RestoreRefused("session_running"));
    });

    it("holds a prompt's before state, and so the prompt, while the root's lock is held (a restore in its apply), and sends it after", async () => {
        // Says when the capture asks for the root's lock (the second ask: the first is the restore's own below): from then on the prompt can only wait.
        let asks = 0;
        let captureAsked!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
        const asked = new Promise<void>((resolve) => {
            captureAsked = resolve;
        });
        const locks = new (class extends WorktreeLocks {
            public override async run<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
                const running = super.run(key, work);

                asks += 1;

                if (asks === 2) {
                    captureAsked();
                }

                return await running;
            }
        })();
        const made = world({ locks });
        const { agent, session } = await openSession(made);
        const promptsSent = (): number => agent.written.filter((frame) => frame.method === "session/prompt").length;
        let release: () => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });

        // The same key `Checkpoints` takes for this root: a restore holds it from its capture to its last file.
        const restoring = locks.run(folderKey(made.root.folderId), async () => await held);

        session.send("while restoring");
        await asked;

        expect(session.snapshot().status).toBe("busy");
        expect(promptsSent()).toBe(0);

        release();
        await restoring;
        await expect.poll(promptsSent).toBe(1);
    });

    it("holds the root's hooks quiet only while files are put back, and lets go when the restore ends", async () => {
        const held: string[] = [];
        const made = world({
            hold: () => {
                held.push("held");

                return () => {
                    held.push("released");
                };
            },
        });
        const { agent, posted, session } = await openSession(made);

        await prompt(agent, session, "one", () => made.write("a.txt", "a v1\n"));
        await prompt(agent, session, "two", () => made.write("a.txt", "a v2\n"));

        const second = posted.states.filter((state) => state.state === "before")[1]?.id as string;
        const dry = JSON.parse(await runRestore(made.checkpoints, made.root, { checkpointId: second, dryRun: true, selected: [] })) as { token: string };

        // A plan, and an apply refused for a stale token, write nothing: the hooks are not held for them.
        await thrownBy(async () => await runRestore(made.checkpoints, made.root, { checkpointId: second, dryRun: false, planToken: "b".repeat(64), selected: [0] }));
        expect(held).toEqual([]);

        await runRestore(made.checkpoints, made.root, { checkpointId: second, dryRun: false, planToken: dry.token, selected: [0] });

        expect(held).toEqual(["held", "released"]);
    });
});

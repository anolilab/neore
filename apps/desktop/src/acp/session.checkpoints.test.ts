/**
 * How a session records the folder around a turn (`SessionCheckpoints`): a `before` state is taken and posted after the turn's start and before the
 * agent hears the prompt, an `after` state is posted before the turn's end, and neither changes the queue's rules.
 */
import { describe, expect, it } from "vitest";

import type { CheckpointEvent } from "./checkpoints/types";
import type { HostSessionInfo, SessionObserver } from "./ingest";
import type { PermissionGate } from "./permission";
import type { SessionCheckpoints } from "./session";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const HOST_INFO: HostSessionInfo = { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "neore" };

const refuse: PermissionGate = {
    ask: async () => {
        return { outcome: "cancelled" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};

const before = (id: string, extra: Partial<CheckpointEvent> = {}): CheckpointEvent => {
    return { fileCount: 2, id, kind: "checkpoint", state: "before", status: "recorded", ...extra };
};

const after = (id: string): CheckpointEvent => {
    return { fileCount: 3, id, kind: "checkpoint", state: "after", status: "recorded" };
};

const open = async (options: { cancelGraceMs?: number; checkpoints?: SessionCheckpoints; folderIsRemote?: boolean } = {}) => {
    const calls: string[] = [];
    const opened: HostSessionInfo[] = [];
    const observer: SessionObserver = {
        checkpoint: (_id, _turn, event) => {
            calls.push(`checkpoint:${event.state}:${event.status}`);
        },
        permissionRequested: () => {},
        permissionResolved: () => {},
        sessionEnded: () => {},
        sessionOpened: (_id, info) => {
            opened.push(info);
        },
        text: () => {},
        thought: () => {},
        tool: () => {},
        turnEnded: (_id, _turn, reason, _error, { neverSent } = {}) => {
            calls.push(`turnEnded:${reason}${neverSent === true ? ":never sent" : ""}`);
        },
        turnStarted: () => {
            calls.push("turnStarted");
        },
    };
    const agent = memoryAgent();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: refuse,
        hostInfo: HOST_INFO,
        observer,
        onChange: () => {},
        process: agent.process,
        ...options,
    });
    const player = transcriptPlayer(agent);
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), player.play(steps.slice(0, 4))]);

    const promptSent = (): boolean => agent.written.some((frame) => frame.method === "session/prompt");

    return { agent, calls, opened, player, promptSent, session, steps };
};

/** A recorder whose `before` step waits until the test lets it go. */
const gated = () => {
    const seen: string[] = [];
    let release: () => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
    const waiting = new Promise<void>((resolve) => {
        release = resolve;
    });
    const checkpoints: SessionCheckpoints = {
        afterTurn: async (turnId) => {
            seen.push(`after:${turnId}`);

            return after("ckpt_a");
        },
        beforeTurn: async ({ turnId }) => {
            seen.push(`before:${turnId}`);
            await waiting;

            return before("ckpt_a");
        },
        turnFiles: async () => undefined,
    };

    return { checkpoints, release, seen };
};

describe("a session that records the folder around its turns", () => {
    it("posts the turn's start, then the before state, hands the prompt over only after it, and ends the turn after the after state", async () => {
        const { checkpoints, release, seen } = gated();
        const { calls, player, promptSent, session, steps } = await open({ checkpoints });

        expect(session.send("say hi")).toEqual({ status: "started" });

        // The turn is started and the session busy, but the agent has not been given the prompt: the folder is still being recorded.
        await expect.poll(() => seen.length).toBe(1);
        expect(calls).toEqual(["turnStarted"]);
        expect(session.snapshot().status).toBe("busy");
        expect(promptSent()).toBe(false);

        release();
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls).toEqual(["turnStarted", "checkpoint:before:recorded", "checkpoint:after:recorded", "turnEnded:end_turn"]);
        expect(seen).toEqual([`before:${session.snapshot().turns[0]?.id}`, `after:${session.snapshot().turns[0]?.id}`]);
    });

    it("queues a prompt sent while the folder is being recorded, and runs it after the turn, with its own states", async () => {
        const ids: string[] = [];
        const checkpoints: SessionCheckpoints = {
            afterTurn: async () => after("ckpt_x"),
            beforeTurn: async ({ turnId }) => {
                ids.push(turnId);

                return before(`ckpt_${String(ids.length)}`);
            },
            turnFiles: async () => undefined,
        };
        const { calls, player, session, steps } = await open({ checkpoints });

        session.send("say hi");
        expect(session.send("second")).toMatchObject({ status: "queued" });
        await player.play(steps.slice(4));
        await expect.poll(() => ids.length).toBe(2);

        // The first turn's end is not posted before its after state, and the second turn starts after both.
        expect(calls.slice(0, 4)).toEqual(["turnStarted", "checkpoint:before:recorded", "checkpoint:after:recorded", "turnEnded:end_turn"]);
        expect(calls[4]).toBe("turnStarted");
    });

    it("does not send the prompt when a Stop comes while the folder is being recorded, tells the agent nothing, and ends the turn as cancelled with its after state", async () => {
        const { checkpoints, release, seen } = gated();
        // A grace period far shorter than the capture: a Stop that armed the agent's grace timer would end the session before the capture is done.
        const { agent, calls, promptSent, session } = await open({ cancelGraceMs: 30, checkpoints });

        session.send("say hi");
        await expect.poll(() => seen.length).toBe(1);
        session.cancel();
        await new Promise((resolve) => {
            // repo-rule-disable-next-line real-delay-in-test -- the session must stay busy longer than the grace period after a Stop: only time shows that no grace timer ended it
            setTimeout(resolve, 150);
        });

        expect(session.snapshot().status).toBe("busy");

        release();
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(promptSent()).toBe(false);
        expect(agent.written.some((frame) => frame.method === "session/cancel")).toBe(false);
        expect(calls).toEqual(["turnStarted", "checkpoint:before:recorded", "checkpoint:after:recorded", "turnEnded:cancelled:never sent"]);
    });

    it("stops the turn the backend names while its folder is being recorded", async () => {
        const { checkpoints, release, seen } = gated();
        const { promptSent, session } = await open({ checkpoints });

        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => seen.length).toBe(1);

        expect(session.cancelTurn("turn-1")).toBe(true);
        release();
        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(promptSent()).toBe(false);
    });

    it("keeps the queue's drop rule: a Stop while the folder is recorded drops the prompts waiting behind", async () => {
        const { checkpoints, release, seen } = gated();
        const { promptSent, session } = await open({ checkpoints });
        const dropped: string[] = [];

        session.send("say hi");
        session.send("second", {
            onDropped: () => {
                dropped.push("onDropped");
            },
            onTurn: (turn) => {
                dropped.push(turn === undefined ? "dropped" : "ran");
            },
            origin: undefined,
        });
        await expect.poll(() => seen.length).toBe(1);
        session.cancel();
        release();
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(dropped).toEqual(["onDropped", "dropped"]);
        expect(promptSent()).toBe(false);
    });

    it("posts nothing, and takes no after state, for a state the switch or the platform leaves unrecorded", async () => {
        const seen: string[] = [];
        const checkpoints: SessionCheckpoints = {
            afterTurn: async () => {
                seen.push("after");

                return undefined;
            },
            beforeTurn: async () => before("ckpt_off", { reason: "disabled", status: "not_recorded" }),
            turnFiles: async () => undefined,
        };
        const { calls, player, session, steps } = await open({ checkpoints });

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls).toEqual(["turnStarted", "turnEnded:end_turn"]);
        expect(seen).toEqual([]);
    });

    it("posts a state that could not be recorded with its reason, and still sends the prompt", async () => {
        const checkpoints: SessionCheckpoints = {
            afterTurn: async () => after("ckpt_big"),
            beforeTurn: async () => before("ckpt_big", { reason: "too_large", status: "not_recorded" }),
            turnFiles: async () => undefined,
        };
        const { calls, player, session, steps } = await open({ checkpoints });

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls[1]).toBe("checkpoint:before:not_recorded");
    });

    it("sends the prompt when recording throws", async () => {
        const checkpoints: SessionCheckpoints = {
            afterTurn: async () => {
                throw new Error("disk full");
            },
            beforeTurn: async () => {
                throw new Error("disk full");
            },
            turnFiles: async () => undefined,
        };
        const { calls, player, session, steps } = await open({ checkpoints });

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls).toEqual(["turnStarted", "turnEnded:end_turn"]);
    });

    it("records nothing for a folder on another machine", async () => {
        const seen: string[] = [];
        const checkpoints: SessionCheckpoints = {
            afterTurn: async () => {
                seen.push("after");

                return undefined;
            },
            beforeTurn: async () => {
                seen.push("before");

                return before("ckpt_remote");
            },
            turnFiles: async () => undefined,
        };
        const { calls, player, session, steps } = await open({ checkpoints, folderIsRemote: true });

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(seen).toEqual([]);
        expect(calls).toEqual(["turnStarted", "turnEnded:end_turn"]);
    });

    it("reports the files as restorable with the agent's memory left as it was, only when the turns are recorded", async () => {
        const recording = await open({ checkpoints: gated().checkpoints });
        const plain = await open();

        expect(recording.opened[0]?.capabilities?.groups.checkpoints).toEqual({
            fileRollback: { degradation: "divergent", note: expect.any(String), supported: true },
            memoryRollback: { reason: "not_offered", supported: false },
        });
        expect(plain.opened[0]?.capabilities?.groups.checkpoints).toBeUndefined();
    });
});

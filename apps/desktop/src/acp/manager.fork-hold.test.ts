/**
 * A prompt typed on this computer waits for the backend's word on a fork of the chat (`AcpManager.sendLocal`), against a real scripted
 * agent. A prompt the backend already accepted does not: refusing it would leave its turn on "Sending".
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HookApprovals } from "./hooks/approvals";
import type { ForkHold, ForkHoldReserved, ForkRenewal, SessionObserver } from "./host-events";
import { AcpManager, FORK_HELD_MESSAGE } from "./manager";
import { spawnAgent } from "./process";
import { CANCEL_ANSWERED_MS, Scratch } from "./testing/harness";
import { FakeFs } from "./testing/hook-fs";

let scratch: Scratch;
let manager: AcpManager;
let fs: FakeFs;
let stateFolder: string;
let answer: ForkHold;
/** While set, the backend's answer is held back until it is called: a question that is still in the air. */
let release: (() => void) | undefined;
let gate: Promise<void> | undefined;
/** Consumed one per question, in the order they are asked, before `gate`: lets a test answer a later question first. */
let questionGates: Promise<void>[] = [];

/** While set, a clear answer also reserves the chat, as the backend does: the observer hands back a release that records what the session was doing then. */
let reserving = false;
/** What each release found the session doing when it was called. */
const released: { sessionId: string; status: string | undefined }[] = [];
/** Makes the next release throw, as a lost one would. */
let releaseFails = false;
/** How many times a reservation was renewed, and what the backend answers to a renewal. */
let renewals = 0;
let renewAnswer: ForkRenewal = "renewed";
/** The handoff the backend says the chat's agent is still owed: carried by every reserving clear answer while set. */
let owed: string | undefined;
/** The backend says that handoff holds what an API key wrote. */
let owedHoldsKeyWords = false;
/** What the observer was told when a turn started: the session, turn and prompt, and the handoff flag when one was given. */
const startedTurns: Parameters<SessionObserver["turnStarted"]>[] = [];
/** What the observer was told became of words added to a turn: the session, the call and what happened. */
const steerOutcomes: unknown[][] = [];

const answered = async (sessionId: string): Promise<ForkHold | ForkHoldReserved> => {
    await (questionGates.shift() ?? gate);

    if (reserving && answer === "clear") {
        return {
            hold: "clear",
            ...(owed !== undefined && { pendingHandoff: { text: owed, ...(owedHoldsKeyWords && { keyWords: true }) } }),
            release: async () => {
                released.push({ sessionId, status: manager.statusOf(sessionId) });

                if (releaseFails) {
                    throw new Error("the release was lost");
                }
            },
            renew: async () => {
                renewals += 1;

                return renewAnswer;
            },
        };
    }

    return answer;
};
/** While set, the backend's record of a turn's start is not acknowledged until it is called: the turn-start post still in the air. */
let ackStart: (() => void) | undefined;
/** What the observer's `turnStartPosted` does for the next turn; a test sets it to hold the acknowledgement back. */
let startPosted: ((turnId: string) => Promise<void>) | undefined;
const asked: string[] = [];
/** Tests waiting for the backend to have been asked `count` questions; `forkHold` wakes them, so no test polls `asked`. */
let askedWaiters: { count: number; resolve: () => void }[] = [];

/** Settles once the backend has been asked `count` questions: the hand-over reaches `forkHold` through promises and one debounce timer, and says so there. */
const questionAsked = async (count: number): Promise<void> => {
    if (asked.length >= count) {
        return;
    }

    await new Promise<void>((resolve) => {
        askedWaiters.push({ count, resolve });
    });
};
const logged: string[] = [];

const hooks = JSON.stringify({
    hooks: [
        { id: "summary", name: "Summary", on: "manual", prompt: "Summarise." },
        { glob: "src/*.ts", id: "review", name: "Review", on: "saved", prompt: "Review the file." },
        { glob: "src/**", id: "second", name: "Second", on: "saved", prompt: "Also this." },
    ],
    version: 1,
});

const observer = (): SessionObserver => {
    return {
        forkHold: (sessionId) => {
            asked.push(sessionId);

            const due = askedWaiters.filter((entry) => asked.length >= entry.count);

            askedWaiters = askedWaiters.filter((entry) => asked.length < entry.count);

            for (const waiter of due) {
                waiter.resolve();
            }

            return answered(sessionId);
        },
        permissionRequested: vi.fn(),
        permissionResolved: vi.fn(),
        sessionEnded: vi.fn(),
        sessionOpened: vi.fn(),
        steerOutcome: (...told) => {
            steerOutcomes.push(told);
        },
        text: vi.fn(),
        thought: vi.fn(),
        tool: vi.fn(),
        turnEnded: vi.fn(),
        turnStarted: (...args) => {
            startedTurns.push(args);
        },
        turnStartPosted: async (turnId) => await startPosted?.(turnId),
    };
};

/** What a fork's own guard asks (`AcpManager#sourceTakingTurn`) for the session: whether a fork of its agent session would be refused now. */
const forkRefused = (id: string): boolean => {
    const guard = manager as unknown as { sourceTakingTurn: (agentKey: string, source: string) => boolean };
    const native = (manager as unknown as { sessions: Map<string, { agentKey: string; nativeSessionId: string }> }).sessions.get(id);

    return guard.sourceTakingTurn(native?.agentKey ?? "", native?.nativeSessionId ?? "");
};

const start = async (): Promise<string> => {
    const id = await manager.startSession("fake", "Fake", scratch.work);

    await expect.poll(() => fs.watching, { timeout: 4000 }).toBe(true);
    await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

    return id;
};

/** A manager whose hook-build deadline is `forkPrepareMs`, standing for the backend's 30 s lease; `now` is its clock. */
const startWithDeadline = async (forkPrepareMs: number, now?: () => number, forkTurnPostMs?: number, forkRenewMs?: number): Promise<string> => {
    manager.killAll();
    manager = new AcpManager({
        appVersion: "9.9.9",
        cancelGraceMs: CANCEL_ANSWERED_MS,
        forkPrepareMs,
        ...(forkTurnPostMs !== undefined && { forkTurnPostMs }),
        ...(forkRenewMs !== undefined && { forkRenewMs }),
        ...(now !== undefined && { now }),
        observer: observer(),
        onChange: () => {},
        plan: (_key, folder) => scratch.plan({}, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

    const id = await manager.startSession("fake", "Fake", scratch.work);

    await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

    return id;
};

beforeEach(() => {
    scratch = new Scratch();
    stateFolder = mkdtempSync(path.join(tmpdir(), "neore-fork-hold-"));
    answer = "clear";
    reserving = false;
    releaseFails = false;
    renewals = 0;
    renewAnswer = "renewed";
    owed = undefined;
    owedHoldsKeyWords = false;
    startedTurns.length = 0;
    steerOutcomes.length = 0;
    released.length = 0;
    asked.length = 0;
    askedWaiters = [];
    logged.length = 0;
    fs = new FakeFs(scratch.work);
    fs.write(".neore/hooks.json", hooks);
    fs.write("src/a.ts");
    gate = undefined;
    questionGates = [];
    release = undefined;
    ackStart = undefined;
    startPosted = undefined;
    manager = new AcpManager({
        appVersion: "9.9.9",
        cancelGraceMs: CANCEL_ANSWERED_MS,
        hooks: { approvals: new HookApprovals(path.join(stateFolder, "approvals.json")), forkRetryMs: 100, fs },
        hostInfo: () => {
            return { folderId: "folder-1", folderLabel: "project" };
        },
        log: (message) => {
            logged.push(message);
        },
        observer: observer(),
        onChange: () => {},
        plan: (_key, folder) => scratch.plan({}, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });
});

afterEach(() => {
    manager.killAll();
    scratch.dispose();
    rmSync(stateFolder, { force: true, recursive: true });
});

describe("a prompt typed on this computer while a fork of its chat is being copied", () => {
    it("is refused with a message that says why, and never reaches the agent", async () => {
        const id = await start();

        answer = "held";

        await expect(manager.sendLocal(id, "hello")).rejects.toThrow(FORK_HELD_MESSAGE);

        expect(asked).toEqual([id]);
        expect(manager.snapshot(id).turns).toEqual([]);
        expect(scratch.violations()).toEqual([]);
    });

    it("keeps the words of a message sent into a turn that is over, when starting them as a prompt is refused, for the window to give back", async () => {
        const id = await start();

        answer = "held";

        // No turn runs, so the words are handed back and started as a prompt typed here, which the held fork refuses.
        await expect(manager.steerRemote(id, "go left instead", "turn-gone")).rejects.toThrow(FORK_HELD_MESSAGE);

        // Not typed in this window: sent again from its box, they must not pass for that.
        expect(manager.snapshot(id).refused).toEqual([{ at: expect.any(Number), id: expect.any(Number), text: "go left instead" }]);
        expect(manager.snapshot(id).turns).toEqual([]);
    });

    it("gives the words of a message sent into a turn back when the agent was lost or a failure dropped them, and not when a Stop did", async () => {
        const id = await start();
        const session = (manager as unknown as { sessions: Map<string, { steer: () => Promise<unknown>; wasStopped: (turnId: string) => boolean }> }).sessions.get(id);
        const steer = vi.spyOn(session as { steer: () => Promise<unknown> }, "steer");
        const kept = () => manager.snapshot(id).refused?.map((entry) => entry.text) ?? [];

        steer.mockResolvedValueOnce({ status: "lost" });
        await manager.steerRemote(id, "lost words", "turn-1");
        expect(kept()).toEqual(["lost words"]);

        // Dropped, though no Stop named the turn: a failed turn emptied the queue.
        steer.mockResolvedValueOnce({ status: "dropped" });
        await manager.steerRemote(id, "failed turn words", "turn-2");
        expect(kept()).toEqual(["lost words", "failed turn words"]);

        // Dropped by a Stop: the person meant them not to go.
        vi.spyOn(session as { wasStopped: (turnId: string) => boolean }, "wasStopped").mockReturnValue(true);
        steer.mockResolvedValueOnce({ status: "dropped" });
        await manager.steerRemote(id, "stopped words", "turn-3");
        expect(kept()).toEqual(["lost words", "failed turn words"]);
    });

    it("drops the words of a message that were handed back when a Stop named their turn while the fork question was open", async () => {
        const id = await start();
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });

        questionGates = [held];

        // No turn runs, so the words are handed back and started as a prompt typed here, which waits for the backend's answer.
        const sent = manager.steerRemote(id, "go left instead", "turn-gone");

        await questionAsked(1);
        manager.cancelTurn(id, "turn-gone");
        release?.();
        await sent;

        expect(manager.snapshot(id).refused ?? []).toEqual([]);
        expect(manager.snapshot(id).turns).toEqual([]);
    });

    it("tells the backend, by the call's id, that words handed back start as the next message, or were dropped, and nothing when no report was asked for", async () => {
        const id = await start();

        await manager.steerRemote(id, "go left", "turn-gone", { callId: "call-1" });
        expect(steerOutcomes).toEqual([[id, "call-1", "handed_back"]]);

        // Stopped for the turn they named: they do not go, and that is told.
        steerOutcomes.length = 0;
        manager.cancelTurn(id, "turn-stopped");
        await manager.steerRemote(id, "go right", "turn-stopped", { callId: "call-2" });
        expect(steerOutcomes).toEqual([[id, "call-2", "dropped"]]);

        // Refused behind a held fork: not applied, and told so as well as kept for the window.
        steerOutcomes.length = 0;
        answer = "held";
        await expect(manager.steerRemote(id, "go on", "turn-gone", { callId: "call-3" })).rejects.toThrow(FORK_HELD_MESSAGE);
        expect(steerOutcomes).toEqual([[id, "call-3", "dropped"]]);

        // A call that did not ask for the report says nothing.
        steerOutcomes.length = 0;
        answer = "clear";
        await manager.steerRemote(id, "go again", "turn-gone");
        expect(steerOutcomes).toEqual([]);
    });

    it("is refused the same way when the backend could not be asked", async () => {
        const id = await start();

        answer = "unreachable";

        await expect(manager.sendLocal(id, "hello")).rejects.toThrow(FORK_HELD_MESSAGE);
        expect(manager.snapshot(id).turns).toEqual([]);
    });

    it("counts as work a quit would lose until it is handed over, and not after its turn while the backend stays silent", async () => {
        const id = await start();
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });

        questionGates = [held];
        startPosted = async () => new Promise<void>(() => {});

        const sent = manager.sendLocal(id, "hello");

        await questionAsked(1);
        expect(manager.isWorking()).toBe(true);

        release?.();
        await sent;
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        await expect.poll(() => manager.isWorking()).toBe(false);
    });

    it("goes through once no fork is being copied", async () => {
        const id = await start();

        await expect(manager.sendLocal(id, "hello")).resolves.toMatchObject({ status: "started" });
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).turns[0]).toMatchObject({ text: "Hello world", user: "hello" });
    });

    it("reaches the agent in the order it was submitted, even when the first prompt's answer comes last", async () => {
        const id = await start();
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const firstAnswer = new Promise<void>((resolve) => {
            release = resolve;
        });

        // The first question is still in the air when the second is answered.
        questionGates = [firstAnswer, Promise.resolve()];

        const first = manager.sendLocal(id, "first");
        const second = manager.sendLocal(id, "second");

        // Only the first question is asked: the second prompt waits for the first one's hand-over.
        await questionAsked(1);
        expect(asked).toHaveLength(1);
        expect(manager.snapshot(id).turns).toEqual([]);

        release?.();
        await expect(first).resolves.toMatchObject({ status: "started" });
        await expect(second).resolves.toBeDefined();
        await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(2);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["first", "second"]);
        // The second prompt was asked about only once the first was handed over, and again when it left the queue behind the first one's turn.
        expect(asked).toEqual([id, id, id]);
    });

    it("does not hold a later prompt back when an earlier one failed", async () => {
        const id = await start();
        const failed = manager.sendLocal(id, async () => {
            throw new Error("the hooks file is gone");
        });
        const later = manager.sendLocal(id, "after");

        await expect(failed).rejects.toThrow("the hooks file is gone");
        await expect(later).resolves.toMatchObject({ status: "started" });
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        expect(manager.snapshot(id).turns[0]).toMatchObject({ user: "after" });
    });

    describe("when the clear answer also reserved the chat against a fork", () => {
        beforeEach(() => {
            reserving = true;
        });

        it("gives the reservation back once the backend has recorded the turn, with the prompt already in the agent", async () => {
            const id = await start();

            await expect(manager.sendLocal(id, "hello")).resolves.toMatchObject({ status: "started" });

            // The prompt had been handed over (the session reads as taking a turn), so a fork's own guard on the computer takes over from the lease.
            expect(released).toEqual([{ sessionId: id, status: "busy" }]);
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        });

        it("gives it back when the prompt is refused after the answer, so the chat is not held for the lease", async () => {
            const id = await start();

            // A hook's file that cannot be read: the prompt is judged after the answer and never sent.
            await expect(
                manager.sendLocal(id, async () => {
                    throw new Error("the hooks file is gone");
                }),
            ).rejects.toThrow("the hooks file is gone");
            expect(released).toEqual([{ sessionId: id, status: "idle" }]);

            // The agent became busy while the question was in the air: the hook's prompt is refused, and still gives its reservation back.
            released.length = 0;
            manager.send(id, "typed meanwhile");
            await expect(manager.sendLocal(id, "from a hook", { onlyIfIdle: true })).rejects.toThrow("the agent became busy");
            expect(released).toEqual([{ sessionId: id, status: "busy" }]);
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        });

        it("refuses a hook's prompt whose build outlasts the deadline, gives the reservation back, and never sends it even if the build finishes later", async () => {
            const id = await startWithDeadline(50);

            // Fake time from here: the agent is already idle, and only the preparation timer needs to move.
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                let finishBuild: (() => void) | undefined;
                const stalled = manager.sendLocal(
                    id,
                    async () =>
                        await new Promise<string>((resolve) => {
                            finishBuild = () => {
                                resolve("too late");
                            };
                        }),
                );
                const refused = expect(stalled).rejects.toThrow(FORK_HELD_MESSAGE);

                // The question is answered and the build has started; the preparation timer is not due yet.
                await vi.advanceTimersByTimeAsync(49);
                expect(finishBuild).toBeDefined();
                expect(released).toEqual([]);

                await vi.advanceTimersByTimeAsync(1);
                await refused;
                expect(released).toEqual([{ sessionId: id, status: "idle" }]);

                // The stalled read comes back after the reservation was given up: its prompt goes nowhere.
                finishBuild?.();
                await vi.advanceTimersByTimeAsync(0);
            } finally {
                vi.useRealTimers();
            }

            expect(manager.snapshot(id).turns).toEqual([]);
            expect(manager.statusOf(id)).toBe("idle");
        });

        it("refuses a hook's prompt whose build finished after the deadline even when the preparation timer had not fired", async () => {
            let clock = 0;
            const id = await startWithDeadline(50, () => clock);

            // The build completes at once, but the clock says it took longer than the deadline: the process stalled, and the overdue timer has not run.
            await expect(
                manager.sendLocal(id, async () => {
                    clock += 51;

                    return "overdue";
                }),
            ).rejects.toThrow(FORK_HELD_MESSAGE);
            expect(released).toEqual([{ sessionId: id, status: "idle" }]);
            expect(manager.snapshot(id).turns).toEqual([]);

            // Within the deadline the same build goes through.
            await expect(
                manager.sendLocal(id, async () => {
                    clock += 50;

                    return "in time";
                }),
            ).resolves.toMatchObject({ status: "started" });
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        });

        it("keeps the chat reserved against a fork until the backend has recorded the turn's start, though the prompt is in the agent and its turn is over", async () => {
            const id = await start();

            // The turn-start post is in the air until `ackStart` is called.
            startPosted = async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    ackStart = resolve;
                });

            await expect(manager.sendLocal(id, "hello")).resolves.toMatchObject({ status: "started" });
            // The scripted turn is short: it is over while the post is still not acknowledged, so the busy check alone would find the session idle.
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            expect(forkRefused(id)).toBe(true);
            expect(released).toEqual([]);

            ackStart?.();
            await expect.poll(() => released.length).toBe(1);
            await expect.poll(() => forkRefused(id)).toBe(false);
            expect(released).toEqual([{ sessionId: id, status: "idle" }]);
        });

        it("gives the reservation back after the bounded wait when the turn-start post never succeeds, and when it fails outright", async () => {
            const id = await startWithDeadline(10_000, undefined, 500);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            // A post that is retried for ever: the desktop gives the reservation up after `forkTurnPostMs`, not never.
            startPosted = async () => await new Promise<void>(() => {});
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                const sent = manager.sendLocal(id, "hello");

                await vi.advanceTimersByTimeAsync(0);
                await sent;
                await vi.advanceTimersByTimeAsync(499);
                expect(forkRefused(id)).toBe(true);
                expect(released).toEqual([]);

                await vi.advanceTimersByTimeAsync(1);
                expect(released).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }

            // Once the agent's own turn is over nothing holds the chat any more: the reservation did not outlive the bounded wait.
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
            expect(forkRefused(id)).toBe(false);

            // A record that fails outright gives it back too.
            startPosted = async () => {
                throw new Error("the post failed");
            };
            await manager.sendLocal(id, "again");
            await expect.poll(() => released.length).toBe(2);
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
            expect(forkRefused(id)).toBe(false);
        });

        it("retries a renewal the backend could not be reached for after the short retry, inside the lease", async () => {
            const id = await startWithDeadline(10_000, () => 0, 100_000, 20_000);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            startPosted = async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    ackStart = resolve;
                });
            renewals = 0;
            renewAnswer = "unreachable";
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                const sent = manager.sendLocal(id, "hello");

                await vi.advanceTimersByTimeAsync(0);
                await sent;

                // The first renewal, at the interval, finds the backend unreachable: the next comes 4 s later, inside the 30 s lease,
                // not a full interval later.
                await vi.advanceTimersByTimeAsync(19_999);
                expect(renewals).toBe(0);
                await vi.advanceTimersByTimeAsync(1);
                expect(renewals).toBe(1);
                await vi.advanceTimersByTimeAsync(3999);
                expect(renewals).toBe(1);
                await vi.advanceTimersByTimeAsync(1);
                expect(renewals).toBe(2);

                ackStart?.();
                await vi.advanceTimersByTimeAsync(0);
            } finally {
                renewAnswer = "renewed";
                vi.useRealTimers();
            }
        });

        it("renews the reservation while the turn-start post is still retrying, and gives it back once the post is acknowledged", async () => {
            const id = await startWithDeadline(10_000, () => 0, 10_000, 100);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            startPosted = async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    ackStart = resolve;
                });
            renewals = 0;
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                const sent = manager.sendLocal(id, "hello");

                await vi.advanceTimersByTimeAsync(0);
                await sent;

                // The post is still in the air at each renewal: the reservation is kept, and renewed once per interval.
                await vi.advanceTimersByTimeAsync(99);
                expect(renewals).toBe(0);
                await vi.advanceTimersByTimeAsync(1);
                expect(renewals).toBe(1);
                await vi.advanceTimersByTimeAsync(300);
                expect(renewals).toBe(4);
                expect(released).toEqual([]);

                // The acknowledgement gives it back and ends the renewals.
                ackStart?.();
                await vi.advanceTimersByTimeAsync(0);
                expect(released).toHaveLength(1);
                await vi.advanceTimersByTimeAsync(1000);
                expect(renewals).toBe(4);
            } finally {
                vi.useRealTimers();
            }
        });

        it("stops renewing and gives the reservation back once the total time since the turn ran is over", async () => {
            const id = await startWithDeadline(10_000, () => 0, 1000, 100);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            // A post that never succeeds.
            startPosted = async () => await new Promise<void>(() => {});
            renewals = 0;
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                const sent = manager.sendLocal(id, "hello");

                await vi.advanceTimersByTimeAsync(0);
                await sent;
                await vi.advanceTimersByTimeAsync(999);
                expect(renewals).toBe(9);
                expect(released).toEqual([]);

                await vi.advanceTimersByTimeAsync(1);
                expect(released).toHaveLength(1);

                const total = renewals;

                await vi.advanceTimersByTimeAsync(2000);
                expect(renewals).toBe(total);
                expect(released).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it("stops renewing once the backend refuses a renewal, but still waits for the post up to the total", async () => {
            const id = await startWithDeadline(10_000, () => 0, 1000, 100);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            startPosted = async () => await new Promise<void>(() => {});
            renewals = 0;
            renewAnswer = "refused";
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                const sent = manager.sendLocal(id, "hello");

                await vi.advanceTimersByTimeAsync(0);
                await sent;
                await vi.advanceTimersByTimeAsync(500);
                expect(renewals).toBe(1);

                // A refusal is not a reason to let the chat go early: the local wait runs to its total.
                expect(forkRefused(id)).toBe(true);
                expect(released).toEqual([]);

                await vi.advanceTimersByTimeAsync(500);
                expect(released).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it("times the first renewal from the answer, not from the turn, so a hook's prompt built for a while is renewed before its lease runs out", async () => {
            let clock = 0;
            const id = await startWithDeadline(10_000, () => clock, 10_000, 100);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            startPosted = async () => await new Promise<void>(() => {});
            renewals = 0;
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

            try {
                // The build took 60 ms of the 100 ms between renewals, so the first one is due 40 ms after the turn runs.
                const sent = manager.sendLocal(id, async () => {
                    clock += 60;

                    return "hello";
                });

                await vi.advanceTimersByTimeAsync(0);
                await sent;
                await vi.advanceTimersByTimeAsync(39);
                expect(renewals).toBe(0);
                await vi.advanceTimersByTimeAsync(1);
                expect(renewals).toBe(1);
                await vi.advanceTimersByTimeAsync(100);
                expect(renewals).toBe(2);
            } finally {
                vi.useRealTimers();
            }
        });

        it("gives it back when the session refuses the prompt", async () => {
            const id = await start();

            await expect(manager.sendLocal(id, " ".repeat(3))).rejects.toThrow("a prompt is 1 to 100000 characters");
            expect(released).toHaveLength(1);
        });

        it("reserves nothing, so releases nothing, for a prompt that is held back", async () => {
            const id = await start();

            for (const held of ["held", "unreachable"] as const) {
                answer = held;
                // eslint-disable-next-line no-await-in-loop -- one after another, as a person sends
                await expect(manager.sendLocal(id, "hello")).rejects.toThrow(FORK_HELD_MESSAGE);
            }

            expect(released).toEqual([]);
        });

        it("still sends the prompt when its release is lost", async () => {
            const id = await start();

            releaseFails = true;

            await expect(manager.sendLocal(id, "hello")).resolves.toMatchObject({ status: "started" });
            expect(released).toHaveLength(1);
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        });
    });

    it("does not hold back a prompt the backend already accepted", async () => {
        const id = await start();

        answer = "held";

        expect(manager.send(id, "hello")).toMatchObject({ status: "started" });
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).turns[0]).toMatchObject({ user: "hello" });
        expect(asked).toEqual([]);
    });

    it("holds back a manual hook's prompt too, and says why", async () => {
        const id = await start();
        const view = await manager.hooks(id);

        await manager.approveHooks(id, view.hash as string);

        answer = "held";

        await expect(manager.runHook(id, "summary", view.hash as string)).rejects.toThrow(FORK_HELD_MESSAGE);
        expect(manager.snapshot(id).turns).toEqual([]);

        answer = "clear";
        await manager.runHook(id, "summary", view.hash as string);
        await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(1);
    });

    it("needs no backend to be asked when the session has no observer", async () => {
        manager.killAll();
        manager = new AcpManager({
            appVersion: "9.9.9",
            cancelGraceMs: CANCEL_ANSWERED_MS,
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({}, folder),
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });

        const id = await manager.startSession("fake", "Fake", scratch.work);

        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        await expect(manager.sendLocal(id, "hello")).resolves.toMatchObject({ status: "started" });
    });

    describe("a file-event hook that waits for the backend's answer", () => {
        const hold = (): void => {
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            gate = new Promise<void>((resolve) => {
                release = resolve;
            });
        };

        const approved = async (id: string): Promise<void> => {
            const view = await manager.hooks(id);

            await manager.approveHooks(id, view.hash as string);
        };

        it("does not queue its prompt behind a turn that started while it waited", async () => {
            const id = await start();

            await approved(id);
            hold();
            fs.emit("change", "src/a.ts");
            await questionAsked(1);
            expect(asked).toHaveLength(1);

            // The person types while the question is still in the air; the hook's prompt must not run after it.
            manager.send(id, "typed meanwhile");
            release?.();
            // The runner says when it drops the prompt (the turn started while it waited); that, not a pause, is the end of the hand-over.
            await expect.poll(() => logged.some((line) => line.includes("a hook's prompt was not sent: a turn started first")), { timeout: 8000 }).toBe(true);
            await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

            expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["typed meanwhile"]);
        });

        it("is kept when the backend says a fork is being copied, and delivered once it says clear", async () => {
            const id = await start();

            await approved(id);
            answer = "held";
            fs.emit("change", "src/a.ts");
            await questionAsked(1);
            expect(asked).toHaveLength(1);

            // Refused: nothing reached the agent, and the trigger is still waiting.
            expect(manager.snapshot(id).turns).toEqual([]);

            answer = "clear";
            await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(1);
            expect(manager.snapshot(id).turns[0]?.user).toContain("Review the file.");
        });

        // That no second prompt starts while the first waits is a timing assertion, kept on fake timers in `hooks/runner.test.ts`.
        it("sends its prompt once the answer comes, built from the file as it stands then", async () => {
            const id = await start();

            await approved(id);
            hold();
            fs.emit("change", "src/a.ts");
            await questionAsked(1);
            expect(asked).toHaveLength(1);

            release?.();
            await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(1);
            expect(manager.snapshot(id).turns[0]?.user).toContain("Review the file.");
        });

        it("is not sent when the approval was revoked while the question was in the air", async () => {
            const id = await start();

            await approved(id);
            hold();
            fs.emit("change", "src/a.ts");
            await questionAsked(1);
            expect(asked).toHaveLength(1);

            await manager.revokeHooks(id);
            release?.();
            await expect.poll(() => logged.some((line) => line.includes("a hook's prompt was not sent")), { timeout: 8000 }).toBe(true);

            expect(manager.snapshot(id).turns).toEqual([]);
        });
    });
});

describe("a prompt typed here in a chat whose agent is still owed a handoff", () => {
    beforeEach(() => {
        reserving = true;
        owed = "Earlier conversation: the question and its answer.";
    });

    /** What the agent was sent, as the prompts it received. */
    const received = (): (string | undefined)[] => scratch.log().flatMap((entry) => (entry.prompt === undefined ? [] : [entry.prompt]));

    it("is sent with the handoff in front of it, and is shown and posted as the typed words alone", async () => {
        const id = await start();

        await expect(manager.sendLocal(id, "hello")).resolves.toMatchObject({ status: "started" });
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["Earlier conversation: the question and its answer.\n\nhello"]);
        expect(manager.snapshot(id).turns[0]).toMatchObject({ user: "hello" });
        // The observer is told the turn carried it, with the typed words: that post is what ends the backend's wait.
        expect(startedTurns).toEqual([[id, expect.any(String), "hello", { carriesHandoff: true, typed: false }]]);
        expect(scratch.violations()).toEqual([]);
    });

    it("tells the session that the handoff holds a key's words, on the prompt that takes it alone", async () => {
        owedHoldsKeyWords = true;

        const id = await start();
        const session = (manager as unknown as { sessions: Map<string, { send: (...args: unknown[]) => unknown }> }).sessions.get(id);
        const send = vi.spyOn(session as { send: (...args: unknown[]) => unknown }, "send");

        await manager.sendLocal(id, "hello");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        await manager.sendLocal(id, "again");

        expect(send.mock.calls.map(([, options]) => (options as { keyWords?: boolean }).keyWords)).toEqual([true, false]);
    });

    it("is told as typed when it was typed in the window, at once and from the queue, with the handoff or without", async () => {
        const id = await start();

        await manager.sendLocal(id, "slow turn", { typed: true });
        await manager.sendLocal(id, "queued", { typed: true });
        await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(2);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(startedTurns).toEqual([
            [id, expect.any(String), "slow turn", { carriesHandoff: true, typed: true }],
            [id, expect.any(String), "queued", { carriesHandoff: false, typed: true }],
        ]);
    });

    it("is not told as typed when it came from the web or the phone: sent by the backend, or handed back by the agent", async () => {
        owed = undefined;

        const id = await start();

        manager.send(id, "from the backend", { origin: undefined, turnId: "turn-1" });
        await manager.steerRemote(id, "go left instead", "turn-gone");
        await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(2);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(startedTurns).toEqual([
            [id, "turn-1", "from the backend", { carriesHandoff: false, typed: false }],
            [id, expect.any(String), "go left instead", { carriesHandoff: false, typed: false }],
        ]);
    });

    it("is sent unchanged, with no flag, when the answer owes nothing", async () => {
        owed = undefined;

        const id = await start();

        await manager.sendLocal(id, "hello");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["hello"]);
        expect(startedTurns).toEqual([[id, expect.any(String), "hello", { carriesHandoff: false, typed: false }]]);
    });

    it("puts it in front of one prompt only, though the backend has not heard of the first yet and still offers it", async () => {
        const id = await start();

        await manager.sendLocal(id, "first");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        await manager.sendLocal(id, "second");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["Earlier conversation: the question and its answer.\n\nfirst", "second"]);
        expect(startedTurns.map((args) => args[3]?.carriesHandoff)).toEqual([true, false]);
    });

    it("is not given to a queued prompt behind the one that carries it", async () => {
        const id = await start();

        manager.send(id, "slow turn");

        await manager.sendLocal(id, "queued one");
        await manager.sendLocal(id, "queued two");
        await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(3);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["slow turn", "Earlier conversation: the question and its answer.\n\nqueued one", "queued two"]);
    });

    it("stays owed when the prompt is refused, so the next prompt carries it", async () => {
        const id = await start();

        answer = "held";
        await expect(manager.sendLocal(id, "refused")).rejects.toThrow(FORK_HELD_MESSAGE);
        expect(received()).toEqual([]);

        answer = "clear";
        await manager.sendLocal(id, "next");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["Earlier conversation: the question and its answer.\n\nnext"]);
    });

    it("stays owed when a queued prompt that was to carry it is refused before it runs", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "second")).resolves.toMatchObject({ status: "queued" });

        // A fork of the chat was queued while the prompt waited: its second question is refused and it never runs.
        answer = "held";
        await expect.poll(() => logged.some((line) => line.includes("a queued prompt was not sent")), { timeout: 8000 }).toBe(true);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        answer = "clear";
        await manager.sendLocal(id, "third");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["slow turn", "Earlier conversation: the question and its answer.\n\nthird"]);
    });

    it("stays owed when a Stop drops the queued prompt that was to carry it", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "queued")).resolves.toMatchObject({ status: "queued" });

        manager.cancel(id);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        await manager.sendLocal(id, "after");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(received()).toEqual(["slow turn", "Earlier conversation: the question and its answer.\n\nafter"]);
    });

    it("is not sent, with or without the handoff, when the backend could not be asked", async () => {
        const id = await start();

        answer = "unreachable";
        await expect(manager.sendLocal(id, "hello")).rejects.toThrow(FORK_HELD_MESSAGE);

        expect(received()).toEqual([]);
        expect(startedTurns).toEqual([]);
    });
});

describe("a prompt typed here that is waiting when the person presses Stop", () => {
    beforeEach(() => {
        reserving = true;
    });

    it("is not sent when the answer comes after the Stop, gives its reservation back, and does not hold back a prompt typed after it", async () => {
        const id = await start();
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const answerLate = new Promise<void>((resolve) => {
            release = resolve;
        });

        questionGates = [answerLate];

        const waiting = manager.sendLocal(id, "late");
        const refused = expect(waiting).rejects.toThrow("stopped before it was sent");

        await questionAsked(1);

        // The prompt is not in the session's queue, so the Stop has nothing to drop there.
        manager.cancel(id);
        release?.();
        await refused;

        expect(manager.snapshot(id).turns).toEqual([]);
        expect(released).toEqual([{ sessionId: id, status: "idle" }]);

        // A prompt submitted after the Stop is a new submission.
        await expect(manager.sendLocal(id, "fresh")).resolves.toMatchObject({ status: "started" });
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["fresh"]);
    });
});

describe("a prompt typed here that waits behind a running turn", () => {
    beforeEach(() => {
        reserving = true;
    });

    it("is asked about again when its turn comes, so an answer that lapsed while it waited is not relied on", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "second")).resolves.toMatchObject({ status: "queued" });
        expect(asked).toEqual([id]);

        await expect.poll(() => manager.snapshot(id).turns.length, { timeout: 8000 }).toBe(2);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(asked).toEqual([id, id]);
        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["slow turn", "second"]);
        // The first answer's reservation is given back when the second one replaces it, and that one when the turn is recorded.
        expect(released).toHaveLength(2);
        // A prompt that was sent is not reported as refused.
        expect(manager.snapshot(id)).not.toHaveProperty("refused");
    });

    it("is not sent when that second question is refused, reports it, and gives the reservation back", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "second")).resolves.toMatchObject({ status: "queued" });

        // A fork of the chat was queued while the prompt waited.
        answer = "held";

        await expect.poll(() => logged.some((line) => line.includes("a queued prompt was not sent")), { timeout: 8000 }).toBe(true);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["slow turn"]);
        expect(manager.snapshot(id).queued).toEqual([]);
        expect(asked).toEqual([id, id]);
        expect(released).toHaveLength(1);
        expect(scratch.violations()).toEqual([]);
        // The window cleared the text when it was queued: the refusal is kept for it, with the text, to show and to give back.
        expect(manager.snapshot(id).refused).toEqual([{ at: expect.any(Number), id: expect.any(Number), text: "second" }]);
    });

    it("keeps words added to a turn for the window when they were handed back, queued behind a running turn and then refused", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await manager.steerRemote(id, "go left instead", "turn-gone");
        expect(manager.snapshot(id).queued).toHaveLength(1);

        answer = "held";

        await expect.poll(() => logged.some((line) => line.includes("a queued prompt was not sent")), { timeout: 8000 }).toBe(true);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).refused?.map((entry) => entry.text)).toEqual(["go left instead"]);
    });

    it("does not run words added to a turn that a Stop named after they were queued behind a later turn", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await manager.steerRemote(id, "go left instead", "turn-gone");
        expect(manager.snapshot(id).queued).toHaveLength(1);

        manager.cancelTurn(id, "turn-gone");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["slow turn"]);
        expect(manager.snapshot(id).refused ?? []).toEqual([]);
    });

    it("keeps each refused prompt for the window, in order, until the session is forgotten", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "second")).resolves.toMatchObject({ status: "queued" });
        await expect(manager.sendLocal(id, "third")).resolves.toMatchObject({ status: "queued" });
        answer = "held";

        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        await expect.poll(() => manager.snapshot(id).refused?.length, { timeout: 8000 }).toBe(2);

        const refused = manager.snapshot(id).refused ?? [];

        expect(refused.map((entry) => entry.text)).toEqual(["second", "third"]);
        expect(refused[1]?.id).toBeGreaterThan(refused[0]?.id ?? Infinity);
        // Reading it does not use it up: a window that read a stale answer reads it again.
        expect(manager.snapshot(id).refused).toEqual(refused);
        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["slow turn"]);
    });

    it("is kept for the window, with its text, when a Stop drops it from the queue, and is not sent", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "second", { typed: true })).resolves.toMatchObject({ status: "queued" });
        await expect(manager.sendLocal(id, async () => "from a hook")).resolves.toMatchObject({ status: "queued" });
        expect(manager.snapshot(id).queued).toEqual(["second", "from a hook"]);

        manager.cancel(id);

        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id).queued).toEqual([]);
        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["slow turn"]);
        // The typed prompt's text goes back to the window; the hook's prompt is not typed text.
        expect(manager.snapshot(id).refused).toEqual([{ at: expect.any(Number), id: expect.any(Number), text: "second", typed: true }]);
        // Neither prompt was judged again: only the first question was asked, and its reservations are given back.
        expect(asked).toEqual([id, id]);
        expect(released).toHaveLength(2);
    });

    it("does not keep a refused hook prompt for the window: it is not typed text", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, async () => "from a hook")).resolves.toMatchObject({ status: "queued" });
        answer = "held";

        await expect.poll(() => logged.some((line) => line.includes("a queued prompt was not sent")), { timeout: 8000 }).toBe(true);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.snapshot(id)).not.toHaveProperty("refused");
    });

    it("is not sent when a Stop comes while that second question is in the air", async () => {
        const id = await start();

        manager.send(id, "slow turn");
        await expect(manager.sendLocal(id, "second")).resolves.toMatchObject({ status: "queued" });

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const answerLate = new Promise<void>((resolve) => {
            release = resolve;
        });

        questionGates = [answerLate];
        await questionAsked(2);
        manager.cancel(id);
        release?.();

        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        expect(manager.snapshot(id).turns.map((turn) => turn.user)).toEqual(["slow turn"]);
        // The lapsed reservation, and the one the late answer made: neither is left to the lease.
        expect(released).toHaveLength(2);
        // A Stop that outdates the prompt while it is judged is a refusal like the others: its text goes back to the window.
        expect(manager.snapshot(id).refused?.map((entry) => entry.text)).toEqual(["second"]);
    });
});

import { describe, expect, it, vi } from "vitest";

import { HANDOFF_OPEN_WAIT_MS } from "./early-sends";
import type { StartCommand } from "./requested-start";
import { runRequestedStart, StartCalledOff } from "./requested-start";
import type { SetupStart } from "./setup/worktree-setup";
import { SETUP_NOTES, SETUP_OPEN_WAIT_MS } from "./setup/worktree-setup";
import { AgentSignedOutError } from "./signed-out";
import { StartModelError } from "./start-model";
import { ProjectNotAcceptedError, UNTRUSTED_FOR_CHAT, UNTRUSTED_PROJECT } from "./untrusted-project";
import { WorktreeStartFailed } from "./worktree-start";

const COMMAND: StartCommand = {
    agentKey: "claude",
    agentLabel: "Claude Code",
    folderId: "f1",
    folderLabel: "repo",
    folderPath: "/code/repo",
    kind: "start",
    sessionId: "s1",
    threadId: "t1",
};
const WORKTREE_COMMAND: StartCommand = { ...COMMAND, worktree: { id: "0a1b2c3d" } };

const dependenciesFor = (folderOf: (command: StartCommand, onNewCheckout: () => void) => Promise<string>) => {
    const startSession = vi.fn(async (_agent: string, _label: string, _folder: string, _remote: object) => "local-1");
    const early = { expect: vi.fn(), failed: vi.fn(), holdsTyped: vi.fn(() => false), opened: vi.fn() };
    const finished = vi.fn(async () => {});
    const worktreeFailed = vi.fn();
    const agentSignedOut = vi.fn();
    const modelNotTaken = vi.fn();
    const poster = { startBegins: vi.fn(), startCalledOff: vi.fn(), startFailed: vi.fn() };
    const projectUntrusted = vi.fn();
    const tellThread = vi.fn();

    return {
        agentSignedOut,
        deps: {
            agentSignedOut,
            assertStillWanted: vi.fn((_command: StartCommand) => {}),
            early: () => early,
            finished,
            folderOf,
            guidanceMayBeHeld: false,
            log: vi.fn(),
            manager: () => {
                return { startSession, tellThread };
            },
            modelNotTaken,
            poster: () => poster,
            projectUntrusted,
            startedByOrigin: false,
            unwatched: false,
            worktreeFailed,
        },
        early,
        finished,
        modelNotTaken,
        poster,
        projectUntrusted,
        startSession,
        tellThread,
        worktreeFailed,
    };
};

describe("a start the backend asked for", () => {
    it("runs the agent in the folder the start names, and tells the held messages it opened", async () => {
        const { deps, early, finished, startSession } = dependenciesFor(async (command) => command.folderPath);

        await runRequestedStart(COMMAND, deps);

        expect(startSession).toHaveBeenCalledWith("claude", "Claude Code", "/code/repo", { folderId: "f1", guidanceMayBeHeld: false, sessionId: "s1", threadId: "t1" }, expect.any(Function));
        expect(early.opened).toHaveBeenCalledWith("local-1");
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it("tells the session that its agent has to ask, where the start says so", async () => {
        const { deps, startSession } = dependenciesFor(async (command) => command.folderPath);

        await runRequestedStart({ ...COMMAND, asks: true }, deps);

        expect(startSession.mock.calls[0]?.[3]).toMatchObject({ asks: true });
    });

    it("runs the agent in the worktree and never in the approved folder when the start asked for one", async () => {
        const { deps, startSession } = dependenciesFor(async () => "/code/repo.neore-worktrees/0a1b2c3d");

        await runRequestedStart(WORKTREE_COMMAND, deps);

        expect(startSession).toHaveBeenCalledTimes(1);
        expect(startSession.mock.calls[0]?.[2]).toBe("/code/repo.neore-worktrees/0a1b2c3d");
        expect(startSession.mock.calls.flat()).not.toContain("/code/repo");
    });

    it("has the messages wait longer for every start in a worktree, from before it takes the lock, and for no other", async () => {
        const { deps, early } = dependenciesFor(async () => "/code/repo.neore-worktrees/0a1b2c3d");
        const worktreeLock = vi.fn(async (_key: string, work: () => Promise<unknown>) => await work());

        await runRequestedStart(COMMAND, deps);
        expect(early.expect).not.toHaveBeenCalled();

        await runRequestedStart(WORKTREE_COMMAND, { ...deps, worktreeLock } as never);
        expect(early.expect).toHaveBeenCalledExactlyOnceWith("s1", SETUP_OPEN_WAIT_MS);
        expect(early.expect.mock.invocationCallOrder[0]).toBeLessThan(worktreeLock.mock.invocationCallOrder[0] as number);

        // A start that first fetches the work of another computer has a wait of its own.
        const handoff = { id: "11223344", repoKey: "0a".repeat(16), seal: "0b".repeat(16) };

        await runRequestedStart({ ...WORKTREE_COMMAND, worktree: { handoff, id: "0a1b2c3d" } }, deps);
        expect(early.expect).toHaveBeenLastCalledWith("s1", HANDOFF_OPEN_WAIT_MS);
    });

    it("starts no agent anywhere when the worktree could not be made, tells the backend with the phrase, and fails the held messages with it", async () => {
        const phrase = "git could not make or read the worktree";
        const { deps, early, finished, startSession, worktreeFailed } = dependenciesFor(async () => {
            throw new WorktreeStartFailed(phrase);
        });

        await runRequestedStart(WORKTREE_COMMAND, deps);

        // The fail-without-fix check: a build that fell back to the approved folder would call this with `/code/repo`.
        expect(startSession).not.toHaveBeenCalled();
        expect(worktreeFailed).toHaveBeenCalledWith("s1", phrase);
        expect(early.failed).toHaveBeenCalledWith("s1", phrase);
        expect(early.opened).not.toHaveBeenCalled();
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it("does not report a worktree failure for any other failure, and still lets the receipt go", async () => {
        const { deps, early, finished, worktreeFailed } = dependenciesFor(async (command) => command.folderPath);

        deps.manager = () => {
            throw new Error("agents cannot run on this platform");
        };

        await runRequestedStart(WORKTREE_COMMAND, deps);

        expect(worktreeFailed).not.toHaveBeenCalled();
        expect(early.failed).toHaveBeenCalledWith("s1", "agents cannot run on this platform");
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it("fails closed when the worktree could not be found for a reason the engine did not name: still no agent in the approved folder", async () => {
        const { deps, startSession } = dependenciesFor(async () => {
            throw new Error("something else");
        });

        await runRequestedStart(WORKTREE_COMMAND, deps);

        expect(startSession).not.toHaveBeenCalled();
    });

    it("resolves the folder and registers the session inside the worktree's lock, and takes none for a start with no worktree", async () => {
        const order: string[] = [];
        const { deps, startSession } = dependenciesFor(async () => {
            order.push("folder");

            return "/code/repo.neore-worktrees/0a1b2c3d";
        });

        startSession.mockImplementation(async () => {
            order.push("session");

            return "local-1";
        });

        const worktreeLock = vi.fn(async (_key: string, work: () => Promise<unknown>) => {
            order.push("lock");

            const result = await work();

            order.push("unlock");

            return result;
        });

        await runRequestedStart(WORKTREE_COMMAND, { ...deps, worktreeLock } as never);
        expect(worktreeLock).toHaveBeenCalledWith("f1/0a1b2c3d", expect.any(Function));
        expect(order).toEqual(["lock", "folder", "session", "unlock"]);

        await runRequestedStart(COMMAND, { ...deps, worktreeLock } as never);
        expect(worktreeLock).toHaveBeenCalledOnce();
    });

    it("reports a signed-out agent as a code, and still fails the held messages with the agent's words", async () => {
        const { agentSignedOut, deps, early, finished, startSession } = dependenciesFor(async (command) => command.folderPath);

        startSession.mockRejectedValueOnce(new AgentSignedOutError("the agent needs you to sign in first"));

        await runRequestedStart(COMMAND, deps);

        expect(agentSignedOut).toHaveBeenCalledWith("s1");
        expect(early.failed).toHaveBeenCalledWith("s1", "the agent needs you to sign in first");
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it("reports a project nobody trusts as a code, and tells the held messages where to trust it without a file's name", async () => {
        const { deps, early, finished, projectUntrusted, startSession } = dependenciesFor(async (command) => command.folderPath);

        startSession.mockRejectedValueOnce(new Error(`${UNTRUSTED_PROJECT}: .mcp.json`));

        await runRequestedStart(COMMAND, deps);

        expect(projectUntrusted).toHaveBeenCalledExactlyOnceWith(COMMAND, "untrusted");
        expect(early.failed).toHaveBeenCalledWith("s1", UNTRUSTED_FOR_CHAT, { refusal: "project_untrusted" });
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it("that nobody typed is said to be so, and reports a project that is not what the person trusted", async () => {
        const { deps, early, projectUntrusted, startSession } = dependenciesFor(async (command) => command.folderPath);

        startSession.mockRejectedValueOnce(new ProjectNotAcceptedError("changed"));

        await runRequestedStart(COMMAND, { ...deps, unwatched: true });

        expect(startSession.mock.calls[0]?.[3]).toMatchObject({ unwatched: true });
        expect(projectUntrusted).toHaveBeenCalledExactlyOnceWith(COMMAND, "changed");
        expect(early.failed).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("Choose “Look again”"), { refusal: "project_untrusted" });
        expect(startSession).toHaveBeenCalledOnce();
    });

    it("that such a project refuses is made again for what the person typed meanwhile, as they would have started it", async () => {
        const { deps, early, poster, projectUntrusted, startSession } = dependenciesFor(async (command) => command.folderPath);

        early.holdsTyped.mockReturnValue(true);
        startSession.mockRejectedValueOnce(new ProjectNotAcceptedError("changed"));

        await runRequestedStart(COMMAND, { ...deps, unwatched: true });

        expect(startSession).toHaveBeenCalledTimes(2);
        expect(startSession.mock.calls[1]?.[3]).not.toHaveProperty("unwatched");
        expect(early.opened).toHaveBeenCalledExactlyOnceWith("local-1");
        expect(early.failed).not.toHaveBeenCalled();
        expect(poster.startFailed).not.toHaveBeenCalled();
        expect(projectUntrusted).not.toHaveBeenCalled();
    });

    it("starts the agent on the model the start names, and reports one it did not take as a code, with nothing sent", async () => {
        const { deps, early, modelNotTaken, startSession } = dependenciesFor(async (command) => command.folderPath);
        const model = { optionId: "model", valueId: "deep" };

        startSession.mockRejectedValueOnce(new StartModelError("refused"));

        await runRequestedStart({ ...COMMAND, model }, deps);

        expect(startSession.mock.calls[0]?.[3]).toMatchObject({ model });
        expect(modelNotTaken).toHaveBeenCalledExactlyOnceWith("s1", "refused");
        expect(early.failed).toHaveBeenCalledWith("s1", "The agent did not take the model this chat was started for. Nothing was sent to it.");
        expect(early.opened).not.toHaveBeenCalled();
    });

    it("reports no code for any other failure", async () => {
        const { agentSignedOut, deps, early, projectUntrusted, startSession } = dependenciesFor(async (command) => command.folderPath);

        startSession.mockRejectedValueOnce(new Error("spawn claude ENOENT"));

        await runRequestedStart(COMMAND, deps);

        expect(agentSignedOut).not.toHaveBeenCalled();
        expect(projectUntrusted).not.toHaveBeenCalled();
        expect(early.failed).toHaveBeenCalledWith("s1", "spawn claude ENOENT");
    });
});

/** A run's end, for the test to decide when it comes. */
const pendingNote = () => {
    let settle: (note: string | undefined) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
    const promise = new Promise<string | undefined>((resolve) => {
        settle = resolve;
    });

    return { promise, resolve: settle };
};

const setupOf = (begin: (command: StartCommand, worktree: string) => Promise<SetupStart | undefined>) => {
    return { begin: vi.fn(begin), starting: vi.fn((_command: StartCommand) => {}) };
};

const givenSetup = (start: SetupStart) => setupOf(async () => start);

describe("the repository's setup script in a start's worktree", () => {
    const WORKTREE = "/code/repo.neore-worktrees/0a1b2c3d";
    const newCheckout = async (_command: StartCommand, onNewCheckout: () => void): Promise<string> => {
        onNewCheckout();

        return WORKTREE;
    };

    it("is looked at only in a checkout this start made, never in a worktree that was there or the approved folder", async () => {
        const setup = setupOf(async () => undefined);

        await runRequestedStart(WORKTREE_COMMAND, { ...dependenciesFor(async () => WORKTREE).deps, setup });
        await runRequestedStart(COMMAND, { ...dependenciesFor(async (command) => command.folderPath).deps, setup });

        expect(setup.begin).not.toHaveBeenCalled();
        // Every start in a worktree is told of, for a Stop to find the thread's run; one in the approved folder is not.
        expect(setup.starting).toHaveBeenCalledExactlyOnceWith(WORKTREE_COMMAND);

        await runRequestedStart(WORKTREE_COMMAND, { ...dependenciesFor(newCheckout).deps, setup });

        expect(setup.begin).toHaveBeenCalledExactlyOnceWith(WORKTREE_COMMAND, WORKTREE);
    });

    it("holds the agent until the script has ended, keeps messages for as long, and gives the note before they go in", async () => {
        const { deps, early, startSession, tellThread } = dependenciesFor(newCheckout);
        const ended = pendingNote();
        const running = runRequestedStart(WORKTREE_COMMAND, { ...deps, setup: givenSetup({ ended: ended.promise, hold: true }) });

        await vi.waitFor(() => expect(early.expect).toHaveBeenCalledTimes(2));
        expect(early.expect).toHaveBeenLastCalledWith("s1", SETUP_OPEN_WAIT_MS);
        expect(startSession).not.toHaveBeenCalled();

        ended.resolve("it failed");
        await running;

        expect(tellThread).toHaveBeenCalledExactlyOnceWith("t1", "it failed", { isForAgent: true });
        expect(tellThread.mock.invocationCallOrder[0]).toBeLessThan(early.opened.mock.invocationCallOrder[0] as number);
    });

    it("starts no agent for a held start that was called off, closes it as never opened, and owes the thread the note", async () => {
        const { deps, early, poster, startSession, tellThread, worktreeFailed } = dependenciesFor(newCheckout);
        const setup = givenSetup({ ended: Promise.resolve(SETUP_NOTES.stopped), hold: true });

        deps.assertStillWanted.mockImplementation(() => {
            throw new StartCalledOff();
        });
        await runRequestedStart(WORKTREE_COMMAND, { ...deps, setup });

        expect(deps.assertStillWanted).toHaveBeenCalledExactlyOnceWith(WORKTREE_COMMAND);
        expect(startSession).not.toHaveBeenCalled();
        expect(tellThread).toHaveBeenCalledExactlyOnceWith("t1", SETUP_NOTES.stopped, { isForAgent: true });
        // Its worktree is a real one: not reported as failed, so it can still be cleaned up.
        expect(worktreeFailed).not.toHaveBeenCalled();
        expect(poster.startCalledOff).toHaveBeenCalledExactlyOnceWith("s1");
        expect(early.failed).toHaveBeenCalledWith("s1", "the start was stopped before the agent began");
    });

    it.each([
        ["a person's Stop, which has no reason of its own", undefined, ""],
        ["a run that came too late", "unattended_late" as const, "in time, so this run was left out"],
        ["a day that is full", "unattended_day_full" as const, "within 24 hours have started"],
    ])("tells the messages that wait of %s", async (_name, refusal, words) => {
        const { deps, early, poster } = dependenciesFor(newCheckout);

        deps.assertStillWanted.mockImplementation(() => {
            throw new StartCalledOff(refusal && { kind: "unattended", refusal });
        });
        await runRequestedStart(WORKTREE_COMMAND, deps);

        expect(early.failed).toHaveBeenCalledExactlyOnceWith(
            "s1",
            "the start was stopped before the agent began",
            ...(refusal === undefined ? [] : [{ kind: "unattended", refusal, words: expect.stringContaining(words) }]),
        );
        expect(poster.startCalledOff).toHaveBeenCalledExactlyOnceWith("s1");
    });

    it.each([
        ["a held", true],
        ["a not held", false],
    ])("keeps the note of %s run for the thread when no agent starts", async (_name, hold) => {
        const { deps, poster, startSession, tellThread } = dependenciesFor(newCheckout);
        const ended = pendingNote();

        startSession.mockRejectedValueOnce(new AgentSignedOutError("sign in first"));

        const running = runRequestedStart(WORKTREE_COMMAND, { ...deps, setup: givenSetup({ ended: ended.promise, hold }) });

        if (hold) {
            ended.resolve("it failed");
        }

        await running;
        ended.resolve("it failed");

        await vi.waitFor(() => expect(tellThread).toHaveBeenCalledExactlyOnceWith("t1", "it failed", { isForAgent: true }));
        expect(poster.startCalledOff).not.toHaveBeenCalled();

        // A held run is heard of before the agent is asked for.
        if (hold) {
            expect(tellThread.mock.invocationCallOrder[0]).toBeLessThan(startSession.mock.invocationCallOrder[0] as number);
        }
    });

    it("starts the agent beside a script it does not wait for, and tells the session how it went", async () => {
        const { deps, early, startSession, tellThread } = dependenciesFor(newCheckout);
        const ended = pendingNote();

        await runRequestedStart(WORKTREE_COMMAND, { ...deps, setup: givenSetup({ ended: ended.promise, hold: false }) });

        expect(startSession).toHaveBeenCalledTimes(1);
        // The start's own wait, and no second one for a script nobody waits for.
        expect(early.expect).toHaveBeenCalledTimes(1);
        expect(early.opened).toHaveBeenCalledWith("local-1");
        expect(tellThread).not.toHaveBeenCalled();

        ended.resolve("it timed out");

        await vi.waitFor(() => expect(tellThread).toHaveBeenCalledExactlyOnceWith("t1", "it timed out", { isForAgent: true }));
    });

    it("says nothing for a run that ended well, and tells only the chat why one was skipped", async () => {
        const quiet = dependenciesFor(newCheckout);

        await runRequestedStart(WORKTREE_COMMAND, { ...quiet.deps, setup: givenSetup({ ended: Promise.resolve(undefined), hold: true }) });
        expect(quiet.tellThread).not.toHaveBeenCalled();

        const skipped = dependenciesFor(newCheckout);

        await runRequestedStart(WORKTREE_COMMAND, { ...skipped.deps, setup: givenSetup({ note: SETUP_NOTES.notApproved }) });
        expect(skipped.tellThread).toHaveBeenCalledExactlyOnceWith("t1", SETUP_NOTES.notApproved, { isForAgent: false });
        expect(skipped.early.expect).toHaveBeenCalledTimes(1);
    });
});

import { describe, expect, it, vi } from "vitest";

import { HANDOFF_OPEN_WAIT_MS } from "./early-sends";
import type { StartCommand } from "./requested-start";
import { runRequestedStart } from "./requested-start";
import { AgentSignedOutError } from "./signed-out";
import { UNTRUSTED_FOR_CHAT, UNTRUSTED_PROJECT } from "./untrusted-project";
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

const dependenciesFor = (folderOf: (command: StartCommand) => Promise<string>) => {
    const startSession = vi.fn(async (_agent: string, _label: string, _folder: string, _remote: object) => "local-1");
    const early = { expect: vi.fn(), failed: vi.fn(), opened: vi.fn() };
    const finished = vi.fn(async () => {});
    const worktreeFailed = vi.fn();
    const agentSignedOut = vi.fn();
    const poster = { startBegins: vi.fn(), startFailed: vi.fn() };
    const projectUntrusted = vi.fn();

    return {
        agentSignedOut,
        deps: {
            agentSignedOut,
            early: () => early,
            finished,
            folderOf,
            guidanceMayBeHeld: false,
            log: vi.fn(),
            manager: () => {
                return { startSession };
            },
            poster: () => poster,
            projectUntrusted,
            worktreeFailed,
        },
        early,
        finished,
        projectUntrusted,
        startSession,
        worktreeFailed,
    };
};

describe("a start the backend asked for", () => {
    it("runs the agent in the folder the start names, and tells the held messages it opened", async () => {
        const { deps, early, finished, startSession } = dependenciesFor(async (command) => command.folderPath);

        await runRequestedStart(COMMAND, deps);

        expect(startSession).toHaveBeenCalledWith("claude", "Claude Code", "/code/repo", { folderId: "f1", guidanceMayBeHeld: false, sessionId: "s1", threadId: "t1" });
        expect(early.opened).toHaveBeenCalledWith("local-1");
        expect(finished).toHaveBeenCalledTimes(1);
    });

    it("runs the agent in the worktree and never in the approved folder when the start asked for one", async () => {
        const { deps, startSession } = dependenciesFor(async () => "/code/repo.neore-worktrees/0a1b2c3d");

        await runRequestedStart(WORKTREE_COMMAND, deps);

        expect(startSession).toHaveBeenCalledTimes(1);
        expect(startSession.mock.calls[0]?.[2]).toBe("/code/repo.neore-worktrees/0a1b2c3d");
        expect(startSession.mock.calls.flat()).not.toContain("/code/repo");
    });

    it("has the messages wait longer for a start that first fetches the work of another computer, and for no other", async () => {
        const { deps, early } = dependenciesFor(async () => "/code/repo.neore-worktrees/0a1b2c3d");
        const handoff = { id: "11223344", repoKey: "0a".repeat(16), seal: "0b".repeat(16) };

        await runRequestedStart(WORKTREE_COMMAND, deps);
        expect(early.expect).not.toHaveBeenCalled();
        await runRequestedStart({ ...WORKTREE_COMMAND, worktree: { handoff, id: "0a1b2c3d" } }, deps);
        expect(early.expect).toHaveBeenCalledWith("s1", HANDOFF_OPEN_WAIT_MS);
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

        expect(projectUntrusted).toHaveBeenCalledExactlyOnceWith(COMMAND);
        expect(early.failed).toHaveBeenCalledWith("s1", UNTRUSTED_FOR_CHAT);
        expect(finished).toHaveBeenCalledTimes(1);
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

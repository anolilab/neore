import { describe, expect, it, vi } from "vitest";

import type { AcpView, AcpWorktree } from "./types";
import type { Inspection } from "./worktree";
import { WORKTREE_PHRASES, WorktreeRefused } from "./worktree";
import { keptMessage, removeRegistered } from "./worktree-registry";

const worktree: AcpWorktree = {
    branch: "neore/0a1b2c3d",
    containerDev: "64768",
    containerIno: "1234",
    createdAt: 1,
    folderId: "f1",
    id: "0a1b2c3d",
    path: "/code/repo.neore-worktrees/0a1b2c3d",
    threadId: "t1",
};
const view: AcpView = {
    agents: [],
    consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: "/code/repo" }],
    envNames: [],
    folderFeatures: { f1: { worktrees: true } },
    worktrees: [worktree],
};
const coreFor = (shown: AcpView = view) => {
    return { acpView: () => JSON.stringify(shown), acpWorktreeUnregister: vi.fn(() => true) };
};
const unsaved = (overrides: Partial<Extract<Inspection, { status: "unsaved" }>> = {}): Inspection => {
    return { hidden: 0, ignoredBytes: 0, ignoredFiles: 0, inProgress: false, status: "unsaved", tracked: 0, unreachable: false, untracked: 0, ...overrides };
};

describe("removing a registered worktree", () => {
    it("asks the engine with the core's own path inputs, then forgets the entry", async () => {
        const core = coreFor();
        const remove = vi.fn(async () => {
            return { status: "removed" as const };
        });

        await expect(removeRegistered(core, "f1", "0a1b2c3d", { remove })).resolves.toEqual({ status: "removed" });
        expect(remove).toHaveBeenCalledWith({ container: { dev: "64768", ino: "1234" }, folderPath: "/code/repo", id: "0a1b2c3d" });
        expect(core.acpWorktreeUnregister).toHaveBeenCalledWith("f1", "0a1b2c3d");
    });

    it("forgets a worktree whose folder is already gone", async () => {
        const core = coreFor();

        const remove = async (): Promise<{ status: "missing" }> => {
            return { status: "missing" };
        };

        await expect(removeRegistered(core, "f1", "0a1b2c3d", { remove })).resolves.toEqual({ status: "missing" });
        expect(core.acpWorktreeUnregister).toHaveBeenCalledOnce();
    });

    it("keeps the folder and the entry when it holds unsaved work, and says how much", async () => {
        const core = coreFor();
        const outcome = await removeRegistered(core, "f1", "0a1b2c3d", {
            remove: async () => { return { inspection: unsaved({ ignoredFiles: 1, tracked: 2, untracked: 1 }), status: "kept" }; },
        });

        expect(outcome).toEqual({ message: expect.stringContaining("2 changed files, 1 new file, 1 ignored file with content"), status: "kept" });
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("refuses with the engine's fixed phrase, and without a path, when the engine refuses", async () => {
        const core = coreFor();
        const outcome = await removeRegistered(core, "f1", "0a1b2c3d", {
            remove: async () => {
                throw new WorktreeRefused("remove_failed");
            },
        });

        expect(outcome).toEqual({ message: WORKTREE_PHRASES.remove_failed, status: "refused" });
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("does nothing for a worktree the core does not list, whatever the window names", async () => {
        const core = coreFor();
        const remove = vi.fn();

        const answers = await Promise.all([removeRegistered(core, "f1", "ffffffff", { remove }), removeRegistered(core, "f2", "0a1b2c3d", { remove })]);

        expect(answers).toEqual([expect.objectContaining({ status: "refused" }), expect.objectContaining({ status: "refused" })]);

        expect(await removeRegistered(coreFor({ ...view, consents: [] }), "f1", "0a1b2c3d", { remove })).toMatchObject({ status: "refused" });
        expect(remove).not.toHaveBeenCalled();
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("does not remove a folder an agent is running in", async () => {
        const core = coreFor();
        const remove = vi.fn();
        const outcome = await removeRegistered(core, "f1", "0a1b2c3d", { remove, running: (entry) => entry.path === worktree.path });

        expect(outcome).toMatchObject({ message: expect.stringContaining("running"), status: "refused" });
        expect(remove).not.toHaveBeenCalled();
    });

    it("lets an unexpected failure through rather than reporting it as a refusal", async () => {
        await expect(
            removeRegistered(coreFor(), "f1", "0a1b2c3d", {
                remove: async () => {
                    throw new Error("disk");
                },
            }),
        ).rejects.toThrow("disk");
    });
});

describe("the words for a kept worktree", () => {
    it("name counts only, never a path or a file", () => {
        const message = keptMessage(unsaved({ hidden: 1, inProgress: true, tracked: 1, unreachable: true }));

        expect(message).toContain("1 changed file");
        expect(message).toContain("1 hidden change");
        expect(message).toContain("a merge, rebase or similar in progress");
        expect(message).toContain("a commit no branch holds");
        expect(message).not.toContain("/");
        expect(keptMessage({ reason: "git_failed", status: "unreadable" } as Inspection)).toContain("could not be checked");
    });
});

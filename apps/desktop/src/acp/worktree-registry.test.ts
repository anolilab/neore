import { describe, expect, it, vi } from "vitest";

import type { AcpView, AcpWorktree } from "./types";
import type { Inspection, RemovalState, RemoveResult } from "./worktree";
import { WorktreeRefused } from "./worktree";
import { folderKey, worktreeKey, WorktreeLocks } from "./worktree-locks";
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
    return { acpView: () => JSON.stringify(shown), acpWorktreeRemoving: vi.fn((_folderId: string, _id: string, _isRemoving: boolean) => true), acpWorktreeUnregister: vi.fn(() => true) };
};
const unsaved = (overrides: Partial<Extract<Inspection, { status: "unsaved" }>> = {}): Inspection => {
    return { deleted: 0, hidden: 0, ignoredBytes: 0, ignoredFiles: 0, inProgress: false, repositories: 0, status: "unsaved", tracked: 0, unreachable: false, untracked: 0, ...overrides };
};

/** Lets everything that is ready to run run, so a step that is held back has had its chance: no time passes. */
const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
        setImmediate(resolve);
    });
};

describe("removing a registered worktree", () => {
    it("asks the engine with the core's own path inputs, then forgets the entry", async () => {
        const core = coreFor();
        const remove = vi.fn(async () => {
            return { status: "removed" as const };
        });

        await expect(removeRegistered(core, "f1", "0a1b2c3d", { remove })).resolves.toEqual({ status: "removed" });
        expect(remove).toHaveBeenCalledWith({ container: { dev: "64768", ino: "1234" }, folderPath: "/code/repo", id: "0a1b2c3d", onBegin: expect.any(Function) });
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
            remove: async () => {
                return { inspection: unsaved({ ignoredFiles: 1, tracked: 2, untracked: 1 }), status: "kept" };
            },
        });

        expect(outcome).toEqual({ message: expect.stringContaining("2 changed files, 1 new file, 1 ignored file with content"), status: "kept" });
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("says in fixed words, without a path, what stands in the way, and takes the mark back when git refused before it changed anything", async () => {
        const core = coreFor();
        const outcome = await removeRegistered(core, "f1", "0a1b2c3d", {
            remove: async () => {
                throw new WorktreeRefused("remove_failed");
            },
        });

        expect(outcome).toEqual({ message: expect.stringContaining("Git refused"), status: "blocked" });
        expect(core.acpWorktreeRemoving.mock.calls).toEqual([["f1", "0a1b2c3d", false]]);
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("takes the mark back when git was never started, and keeps it for any other failure of the step", async () => {
        const failWith = (reason: "git_failed" | "git_missing", begins: boolean) => async (request: { onBegin?: () => void }): Promise<never> => {
                if (begins) {
                    request.onBegin?.();
                }

                throw new WorktreeRefused(reason);
            };
        const core = coreFor();

        await expect(removeRegistered(core, "f1", "0a1b2c3d", { remove: failWith("git_missing", true) })).resolves.toMatchObject({ status: "blocked" });
        expect(core.acpWorktreeRemoving.mock.calls).toEqual([
            ["f1", "0a1b2c3d", true],
            ["f1", "0a1b2c3d", false],
        ]);

        const other = coreFor();

        await expect(removeRegistered(other, "f1", "0a1b2c3d", { remove: failWith("git_failed", true) })).resolves.toMatchObject({ status: "blocked" });
        expect(other.acpWorktreeRemoving.mock.calls).toEqual([["f1", "0a1b2c3d", true]]);
    });

    it.each<[RemovalState, string]>([
        ["leftovers", "stopped"],
        ["waiting", "blocked"],
    ])("leaves a worktree whose earlier removal is not settled alone, and commits nothing of it: %s", async (state, status) => {
        const core = coreFor({ ...view, worktrees: [{ ...worktree, removing: true }] });
        const before = vi.fn();
        const remove = vi.fn();

        await expect(removeRegistered(core, "f1", "0a1b2c3d", { before, remove, settle: async () => state })).resolves.toMatchObject({ status });
        expect(before).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(core.acpWorktreeRemoving).not.toHaveBeenCalled();
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("gives a whole one back before anything else, and asks nothing about one that no removal began", async () => {
        const settle = vi.fn(async (): Promise<RemovalState> => "whole");
        const remove = vi.fn(async (): Promise<RemoveResult> => {
            return { inspection: unsaved({ tracked: 1 }), status: "kept" };
        });
        const marked = coreFor({ ...view, worktrees: [{ ...worktree, removing: true }] });

        await expect(removeRegistered(marked, "f1", "0a1b2c3d", { onlySettle: true, remove, settle })).resolves.toMatchObject({ status: "refused" });
        expect(remove).not.toHaveBeenCalled();
        await expect(removeRegistered(marked, "f1", "0a1b2c3d", { remove, settle })).resolves.toMatchObject({ status: "kept" });
        expect(marked.acpWorktreeRemoving.mock.calls).toEqual([
            ["f1", "0a1b2c3d", false],
            ["f1", "0a1b2c3d", false],
        ]);

        await removeRegistered(coreFor(), "f1", "0a1b2c3d", { remove, settle });
        expect(settle).toHaveBeenCalledTimes(2);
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

    describe("against a start in the same worktree", () => {
        /** A promise a test settles by hand. */
        const gate = () => {
            let open!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            const opened = new Promise<void>((resolve) => {
                open = resolve;
            });

            return { open, opened };
        };

        it("holds a start that arrives while the folder is being removed until the removal is over, so it finds the entry gone and makes the folder again", async () => {
            const core = coreFor();
            const removing = gate();
            const started: string[] = [];
            const locks = new WorktreeLocks();
            const remove = vi.fn(async () => {
                started.push("removing");
                await removing.opened;
                started.push("removed");

                return { status: "removed" as const };
            });

            const removal = removeRegistered(core, "f1", "0a1b2c3d", { locks, remove });

            await Promise.resolve();

            // The start's own work (resolve the folder, spawn) is what the lock holds back.
            const start = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => {
                started.push("start");
            });

            await flush();
            expect(started).toEqual(["removing"]);

            removing.open();
            await Promise.all([removal, start]);

            expect(started).toEqual(["removing", "removed", "start"]);
        });

        it("refuses a removal that arrives while a start holds the worktree, once the start's session is there to be seen", async () => {
            const core = coreFor();
            const starting = gate();
            const sessions = new Set<string>();
            const locks = new WorktreeLocks();
            const remove = vi.fn();

            const start = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => {
                await starting.opened;
                sessions.add(worktree.path);
            });
            const removal = removeRegistered(core, "f1", "0a1b2c3d", { locks, remove, running: (entry) => sessions.has(entry.path) });

            await flush();
            expect(remove).not.toHaveBeenCalled();

            starting.open();
            await start;

            expect(await removal).toMatchObject({ message: expect.stringContaining("running"), status: "refused" });
            expect(remove).not.toHaveBeenCalled();
        });

        it("runs `after` inside the lock, with the outcome, and not for a refusal", async () => {
            const core = coreFor();
            const locks = new WorktreeLocks();
            const order: string[] = [];
            const after = vi.fn(async (outcome: { status: string }) => {
                order.push(`after ${outcome.status}`);
                await flush();
                order.push("after done");
            });

            const remove = async () => {
                return { status: "removed" as const };
            };
            const removal = removeRegistered(core, "f1", "0a1b2c3d", { after, locks, remove });
            const next = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => {
                order.push("next");
            });

            await Promise.all([removal, next]);
            expect(order).toEqual(["after removed", "after done", "next"]);

            await removeRegistered(core, "f1", "0a1b2c3d", { after, locks, remove: vi.fn(), running: () => true });
            expect(after).toHaveBeenCalledOnce();
        });
    });

    describe("the repository's container", () => {
        /** A core whose registry changes as the real one does. */
        const statefulCore = (entries: AcpWorktree[]) => {
            const registry = [...entries];

            return {
                acpView: () => JSON.stringify({ ...view, worktrees: [...registry] }),
                acpWorktreeRemoving: () => true,
                acpWorktreeUnregister: vi.fn((folderId: string, id: string) => {
                    const at = registry.findIndex((candidate) => candidate.folderId === folderId && candidate.id === id);

                    registry.splice(at, 1);

                    return at !== -1;
                }),
            };
        };
        const sibling: AcpWorktree = { ...worktree, branch: "neore/ffeeddcc", id: "ffeeddcc", path: "/code/repo.neore-worktrees/ffeeddcc" };
        const removed = async () => {
            return { status: "removed" as const };
        };

        it("goes with the repository's last worktree, named by the identity the registry held", async () => {
            const dropContainer = vi.fn(async () => {});

            await removeRegistered(statefulCore([worktree]), "f1", "0a1b2c3d", { dropContainer, remove: removed });

            expect(dropContainer).toHaveBeenCalledExactlyOnceWith("/code/repo", { dev: "64768", ino: "1234" });
        });

        it("stays while another worktree of the repository is registered, and when the folder was kept", async () => {
            const dropContainer = vi.fn(async () => {});

            await removeRegistered(statefulCore([worktree, sibling]), "f1", "0a1b2c3d", { dropContainer, remove: removed });
            await removeRegistered(statefulCore([worktree]), "f1", "0a1b2c3d", {
                dropContainer,
                remove: async () => { return { inspection: unsaved({ tracked: 1 }), status: "kept" }; },
            });

            expect(dropContainer).not.toHaveBeenCalled();
        });

        it("is taken away under the repository's lock, so a start that is making a worktree there is not met in the middle", async () => {
            const locks = new WorktreeLocks();
            const dropContainer = vi.fn(async () => {});
            let release!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });

            // A start of another worktree of the repository: its own lock, and the repository's while the folder is made.
            const start = locks.run(worktreeKey("f1", "ffeeddcc"), async () => await locks.run(folderKey("f1"), async () => await gate));
            const remove = vi.fn(removed);
            const removal = removeRegistered(statefulCore([worktree]), "f1", "0a1b2c3d", { dropContainer, locks, remove });

            await flush();
            // The git work is not held back by the repository's lock, only taking the container away is.
            expect(remove).toHaveBeenCalledOnce();
            expect(dropContainer).not.toHaveBeenCalled();

            release();
            await Promise.all([start, removal]);

            expect(dropContainer).toHaveBeenCalledOnce();
        });
    });

    it("refuses before looking when `before` says no, and never calls `after` for it", async () => {
        const remove = vi.fn();
        const after = vi.fn(async () => {});
        const outcome = await removeRegistered(coreFor(), "f1", "0a1b2c3d", { after, before: async () => "Not now.", remove });

        expect(outcome).toEqual({ message: "Not now.", status: "refused" });
        expect(remove).not.toHaveBeenCalled();
        expect(after).not.toHaveBeenCalled();
    });

    it("runs `before` only once nothing works in the worktree, with the registered folder's path", async () => {
        const before = vi.fn(async () => undefined);
        const remove = async (): Promise<{ status: "removed" }> => {
            return { status: "removed" };
        };

        await removeRegistered(coreFor(), "f1", "0a1b2c3d", { before, remove, running: () => true });
        expect(before).not.toHaveBeenCalled();

        await removeRegistered(coreFor(), "f1", "0a1b2c3d", { before, remove });
        expect(before).toHaveBeenCalledExactlyOnceWith(worktree, "/code/repo");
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
        const message = keptMessage(unsaved({ hidden: 1, inProgress: true, repositories: 0, tracked: 1, unreachable: true }));

        expect(message).toContain("1 changed file");
        expect(message).toContain("1 hidden change");
        expect(message).toContain("a merge, rebase or similar in progress");
        expect(message).toContain("a commit no branch holds");
        expect(message).not.toContain("/");
        expect(keptMessage({ reason: "git_failed", status: "unreadable" } as Inspection)).toContain("could not be checked");
    });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { AcpCommand } from "./commands";
import { beginCommitInRoot, commitFolder, coveredFolders, coveredPaths, coveringFor, fetchedFolders } from "./session-root";
import type { AcpApprovals, AcpWorktree } from "./types";
import { folderKey, worktreeKey, WorktreeLocks } from "./worktree-locks";

const agent = { args: [], command: "x", envNames: [], firstParty: false, install: null, key: "claude", label: "Claude", program: null };
const consent = { agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: "/code/repo" };
const worktree = (overrides: Partial<AcpWorktree> = {}): AcpWorktree => {
    return {
        branch: "neore/0a1b2c3d",
        containerDev: "1",
        containerIno: "2",
        createdAt: 1,
        folderId: "f1",
        id: "0a1b2c3d",
        path: "/code/repo.neore-worktrees/0a1b2c3d",
        threadId: "t1",
        ...overrides,
    };
};
const view = (overrides: Partial<AcpApprovals> = {}): AcpApprovals => {
    return { agents: [agent], consents: [consent], folderFeatures: { f1: { worktrees: true } }, worktrees: [worktree()], ...overrides };
};

describe("where a commit may run now", () => {
    const path = "/code/repo.neore-worktrees/0a1b2c3d";
    const repo = { folderId: "f1", folderPath: "/code/repo" };
    const named = { ...repo, worktree: { id: "0a1b2c3d", path } };

    it("is the approved folder, or the registered worktree the core named while the switch is on", () => {
        expect(commitFolder(view(), repo)).toBe("/code/repo");
        expect(commitFolder(view(), named)).toBe(path);
    });

    it("reads a commit command as the core serialises it (`worktree: { id, path }`, beside `folderPath`)", () => {
        const wire = JSON.parse(`{"kind":"commit","folderId":"f1","folderLabel":"repo","folderPath":"/code/repo","message":"m","paths":["a"],"worktree":{"id":"0a1b2c3d","path":"${path}"}}`) as AcpCommand;

        expect(wire.kind === "commit" && commitFolder(view(), wire)).toBe(path);
        // The same command with the key renamed names no worktree, which would be the repository: the shape is what this pins.
        const renamed = JSON.parse(`{"kind":"commit","folderId":"f1","folderLabel":"repo","folderPath":"/code/repo","message":"m","paths":["a"],"worktrees":{"id":"0a1b2c3d","path":"${path}"}}`) as AcpCommand;

        expect(renamed.kind === "commit" && commitFolder(view(), renamed)).not.toBe(path);
    });

    it("is nothing once the folder's approval went, or for a folder the id and path do not both name", () => {
        expect(commitFolder(view({ consents: [] }), repo)).toBeUndefined();
        expect(commitFolder(view({ consents: [] }), named)).toBeUndefined();
        expect(commitFolder(view(), { ...repo, folderPath: "/code/other" })).toBeUndefined();
        expect(commitFolder(view(), { folderId: "f2", folderPath: "/code/repo" })).toBeUndefined();
    });

    it("is nothing for a worktree that is not registered, at another path, another folder's, or switched off; never the folder in its place", () => {
        const another = view({ worktrees: [worktree({ folderId: "f2" })] });

        expect(commitFolder(view({ worktrees: [] }), named)).toBeUndefined();
        expect(commitFolder(view(), { ...repo, worktree: { id: "ffffffff", path } })).toBeUndefined();
        expect(commitFolder(view(), { ...repo, worktree: { id: "0a1b2c3d", path: "/code/repo" } })).toBeUndefined();
        expect(commitFolder(another, named)).toBeUndefined();
        expect(commitFolder(view({ folderFeatures: {} }), named)).toBeUndefined();
        expect(commitFolder(view({ folderFeatures: { f1: { worktrees: false } } }), named)).toBeUndefined();
        // A view with neither field (a server's) covers its approved folders only.
        expect(commitFolder({ agents: [agent], consents: [consent] }, named)).toBeUndefined();
    });

    it("lists the approved folders and the worktrees that are covered now, whichever agent", () => {
        expect(coveredPaths(view())).toEqual(["/code/repo", path]);
        expect(coveredPaths(view({ folderFeatures: {} }))).toEqual(["/code/repo"]);
        expect(coveredPaths(view({ consents: [] }))).toEqual([]);
        expect(coveredPaths({ agents: [agent], consents: [consent] })).toEqual(["/code/repo"]);
    });
});

describe("the folder an agent may work in", () => {
    it("is the approved folder, or a registered worktree of it while the switch is on", () => {
        expect(coveringFor(view(), "claude", "/code/repo")?.worktree).toBeUndefined();
        expect(coveringFor(view(), "claude", "/code/repo.neore-worktrees/0a1b2c3d")).toMatchObject({ consent, worktree: { id: "0a1b2c3d" } });
    });

    it("is an exact match, never a prefix, and never another agent's", () => {
        for (const folder of ["/code/repo/sub", "/code/repo.neore-worktrees/0a1b2c3d/sub", "/code/repo.neore-worktrees/ffffffff", "/code/repo.neore-worktrees", "/code", ""]) {
            expect(coveringFor(view(), "claude", folder), folder).toBeUndefined();
        }

        expect(coveringFor(view(), "other", "/code/repo.neore-worktrees/0a1b2c3d")).toBeUndefined();
    });

    it("does not cover a worktree while the switch is off, the entry is gone or the folder's approval is", () => {
        const path = "/code/repo.neore-worktrees/0a1b2c3d";

        expect(coveringFor(view({ folderFeatures: {} }), "claude", path)).toBeUndefined();
        expect(coveringFor(view({ folderFeatures: { f1: { worktrees: false } } }), "claude", path)).toBeUndefined();
        expect(coveringFor(view({ worktrees: [] }), "claude", path)).toBeUndefined();
        expect(coveringFor(view({ consents: [] }), "claude", path)).toBeUndefined();
        // A view with neither field (a server's) covers its approved folders only.
        expect(coveringFor({ agents: [agent], consents: [consent] }, "claude", path)).toBeUndefined();
        expect(coveringFor({ agents: [agent], consents: [consent] }, "claude", "/code/repo")).toBeDefined();
    });

    it("lists the folders whose worktrees start with a fetch: approved, worktrees on, and the fetch not turned off", () => {
        expect(fetchedFolders(view())).toStrictEqual(["/code/repo"]);
        expect(fetchedFolders(view({ startFromLocal: ["f1"] }))).toStrictEqual([]);
        expect(fetchedFolders(view({ folderFeatures: { f1: { worktrees: false } } }))).toStrictEqual([]);
        expect(fetchedFolders(view({ consents: [] }))).toStrictEqual([]);
    });

    it("lists the approved folders and the covered worktrees", () => {
        expect(coveredFolders(view(), "claude")).toEqual(["/code/repo", "/code/repo.neore-worktrees/0a1b2c3d"]);
        expect(coveredFolders(view({ folderFeatures: {} }), "claude")).toEqual(["/code/repo"]);
        expect(coveredFolders(view(), "other")).toEqual([]);
    });
});

interface CoverRow {
    agent: string;
    approved: boolean;
    expect: "folder" | "worktree" | null;
    name: string;
    path: string;
    registered: boolean;
    removing?: boolean;
    switch: boolean;
}

// The core answers the same rows (`packages/device-core/src/acp_worktree/tests.rs`): the two readings of the rule cannot drift apart.
const rows = JSON.parse(readFileSync(new URL("../../../../packages/device-core/tests/common/worktree_cover.json", import.meta.url), "utf8")) as CoverRow[];

describe("the rule as the core answers it", () => {
    it.each(rows)("$name", (row) => {
        const approvals: AcpApprovals = {
            agents: [agent],
            consents: row.approved ? [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: "/code/repo" }] : [],
            folderFeatures: row.switch ? { f1: { worktrees: true } } : {},
            worktrees: row.registered ? [worktree({ path: "/code/repo.neore-worktrees/0a1b2c3d", ...(row.removing === true && { removing: true }) })] : [],
        };
        const covering = coveringFor(approvals, row.agent, row.path);

        const found = covering?.worktree === undefined ? "folder" : "worktree";

        expect(covering === undefined ? null : found).toBe(row.expect);
    });
});

describe("a worktree's commit and the removal of that worktree", () => {
    const target = { folderId: "f1", folderPath: "/code/repo", worktree: { id: "0a1b2c3d", path: "/code/repo.neore-worktrees/0a1b2c3d" } };

    it("registers its run in the worktree's lock, after a removal that holds it, and sees the worktree gone", async () => {
        const locks = new WorktreeLocks();
        let current = view();
        let release!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const removal = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => {
            await gate;
            current = view({ worktrees: [] });
        });
        const begin = vi.fn((folder: string) => folder);
        const commit = beginCommitInRoot(locks, target, () => current, begin);

        await new Promise<void>((resolve) => {
            setImmediate(resolve);
        });
        expect(begin).not.toHaveBeenCalled();

        release();
        await removal;

        await expect(commit).resolves.toBeUndefined();
        expect(begin).not.toHaveBeenCalled();
    });

    it("registers the run at the worktree's path when it is still registered", async () => {
        const begin = vi.fn((folder: string) => folder);

        await expect(beginCommitInRoot(new WorktreeLocks(), target, () => view(), begin)).resolves.toBe(target.worktree.path);
    });
});

describe("a main-folder commit and a restore of that folder", () => {
    const target = { folderId: "f1", folderPath: "/code/repo" };

    it("registers its run only after a restore that holds the folder's lock, so it never stages files being replaced", async () => {
        const locks = new WorktreeLocks();
        let release!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const restoring = locks.run(folderKey("f1"), async () => await gate);
        const begin = vi.fn((folder: string) => folder);
        const commit = beginCommitInRoot(locks, target, () => view(), begin);

        await new Promise<void>((resolve) => {
            setImmediate(resolve);
        });
        expect(begin).not.toHaveBeenCalled();

        release();
        await restoring;

        await expect(commit).resolves.toBe("/code/repo");
        expect(begin).toHaveBeenCalledTimes(1);
    });

    it("judges the approval again inside the lock, and registers nothing for a folder that is no longer approved", async () => {
        const locks = new WorktreeLocks();
        let current = view();
        let release!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const restoring = locks.run(folderKey("f1"), async () => await gate);
        const begin = vi.fn((folder: string) => folder);
        const commit = beginCommitInRoot(locks, target, () => current, begin);

        current = view({ consents: [] });
        release();
        await restoring;

        await expect(commit).resolves.toBeUndefined();
        expect(begin).not.toHaveBeenCalled();
    });

    it("registers nothing, and frees the lock, when the registration refuses after the wait (the pairing moved while it queued)", async () => {
        const locks = new WorktreeLocks();
        let release!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const earlier = locks.run(folderKey("f1"), async () => await gate);
        let pairing = "first";
        const begin = vi.fn((folder: string) => {
            if (pairing !== "first") {
                throw new Error("the pairing changed");
            }

            return folder;
        });
        const queued = beginCommitInRoot(locks, target, () => view(), begin);

        pairing = "second";
        release();
        await earlier;

        await expect(queued).rejects.toThrow("the pairing changed");

        // The lock is free for the next holder.
        await expect(locks.run(folderKey("f1"), async () => "next")).resolves.toBe("next");
    });

    it("is how the device registers every commit's run: a main-folder commit never goes to git without the folder's lock", () => {
        const device = readFileSync(join(import.meta.dirname, "../device/index.ts"), "utf8");
        const commit = device.slice(device.indexOf('case "commit": {'), device.indexOf('case "permissionAnswer": {'));

        expect(commit).toContain("await beginCommitInRoot(");
        // Judged again inside the registration, once the lock is held, and before the run is registered.
        expect(commit.indexOf("pairingMoved(call)", commit.indexOf("(folder) =>"))).toBeGreaterThan(commit.indexOf("(folder) =>"));
        expect(commit.indexOf("pairingMoved(call)", commit.indexOf("(folder) =>"))).toBeLessThan(commit.indexOf("beginRun(call.callId, folder)"));
        expect(commit).not.toContain("beginRun(call.callId, root)");
    });
});

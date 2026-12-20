import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { coveredFolders, coveringFor } from "./session-root";
import type { AcpApprovals, AcpWorktree } from "./types";

const agent = { args: [], command: "x", envNames: [], install: null, key: "claude", label: "Claude" };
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
            worktrees: row.registered ? [worktree({ path: "/code/repo.neore-worktrees/0a1b2c3d" })] : [],
        };
        const covering = coveringFor(approvals, row.agent, row.path);

        const found = covering?.worktree === undefined ? "folder" : "worktree";

        expect(covering === undefined ? null : found).toBe(row.expect);
    });
});

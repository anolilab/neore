import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AcpView, AcpWorktree } from "../types";
import { isWorktreeGone } from "./gone";

const IDS = { folderId: "0123456789abcdef", worktreeId: "0a1b2c3d" };

let parent = "";

beforeEach(() => {
    const made = mkdtempSync(path.join(tmpdir(), "checkpoints-gone-"));

    parent = realpathSync(made);
    mkdirSync(path.join(parent, "repo"));
});

afterEach(() => {
    rmSync(parent, { force: true, recursive: true });
});

const viewOf = (overrides: Partial<Pick<AcpView, "consents" | "worktrees">> = {}): Pick<AcpView, "consents" | "worktrees"> => {
    return { consents: [{ agentKey: "claude", folderId: IDS.folderId, folderLabel: "repo", folderPath: path.join(parent, "repo") }], worktrees: [], ...overrides };
};

const put = (name: string): Record<string, never> => {
    mkdirSync(path.join(parent, "repo.neore-worktrees", name), { recursive: true });

    return {};
};

describe(isWorktreeGone, () => {
    it("is sure of a worktree that is not registered and not on the disk, beside a folder that is there", async () => {
        expect(await isWorktreeGone(viewOf(), IDS)).toBe(true);
    });

    it.each<[string, () => Partial<Pick<AcpView, "consents" | "worktrees">>]>([
        ["is registered", () => { return { worktrees: [{ folderId: IDS.folderId, id: IDS.worktreeId } as AcpWorktree] }; }],
        ["is still on the disk, as when the list could not be read", () => put(IDS.worktreeId)],
        ["is on the disk under the name an undo gives it", () => put(`${IDS.worktreeId}.undo`)],
        ["is of a folder no agent is approved for", () => { return { consents: [] }; }],
        ["is of a folder that is not there now, as on a disk that is not connected", () => {
                rmSync(path.join(parent, "repo"), { recursive: true });

                return {};
            }],
    ])("is not sure of one that %s", async (_name, arrange) => {
        const overrides = arrange();

        expect(await isWorktreeGone(viewOf(overrides), IDS)).toBe(false);
    });

    it("never says it of the folder itself", async () => {
        expect(await isWorktreeGone(viewOf(), { folderId: IDS.folderId })).toBe(false);
    });
});

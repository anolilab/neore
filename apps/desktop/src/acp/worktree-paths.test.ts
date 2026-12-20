import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { worktreePath } from "./worktree";

interface Vector {
    folder: string;
    id: string;
    path: string | null;
}

// The core makes the same path (`packages/device-core/src/acp_worktree.rs#worktree_path`) and reads the same file: the two cannot drift.
const vectors = JSON.parse(readFileSync(new URL("../../../../packages/device-core/tests/common/worktree_paths.json", import.meta.url), "utf8")) as Vector[];

describe.skipIf(process.platform === "win32")("the worktree path the desktop makes", () => {
    it("has vectors", () => {
        expect(vectors.length).toBeGreaterThan(3);
    });

    it.each(vectors)("is the core's for $folder and $id", ({ folder, id, path }) => {
        if (path === null) {
            expect(() => worktreePath(folder, id)).toThrow();
        } else {
            expect(worktreePath(folder, id)).toBe(path);
        }
    });
});

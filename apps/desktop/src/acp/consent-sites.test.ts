import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const root = path.join(import.meta.dirname, "..");
const TYPESCRIPT = /\.ts$/u;
const TEST_FILE = /\.test\.ts$/u;

const sources = (directory: string): { name: string; text: string }[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            return sources(full);
        }

        return TYPESCRIPT.test(entry.name) && !TEST_FILE.test(entry.name) ? [{ name: path.relative(root, full).split(path.sep).join("/"), text: readFileSync(full, "utf8") }] : [];
    });

const count = (text: string, needles: string[]): number => needles.reduce((total, needle) => total + text.split(needle).length - 1, 0);

/**
 * The TypeScript half of the site list (`acp_worktree.rs`, the Rust test of the same name): a session's folder becomes an approval
 * through `coveringFor` / `sessionFolder` (`session-root.ts`), which read the worktree rules the core applies. A new place that compares a
 * folder with an approval by hand would skip them, so it fails here until it is routed through them or listed with the reason.
 */
describe("every place that turns a session's folder into an approval", () => {
    const files = sources(root).filter((file) => file.name !== "acp/session-root.ts");

    it("compares by hand only where the list below says why", () => {
        const byHand = files
            .map((file) => [file.name, count(file.text, ["folderPath ===", "folderPath !==", "folderId ===", "folderId !==", "=== candidate.folderPath", "=== consent.folderPath", "folderPath.startsWith("])] as const)
            .filter(([, hits]) => hits > 0);

        expect(byHand).toEqual([
            // Not a comparison with an approval: `folderPath !== undefined`.
            ["acp/clone.ts", 1],
            // As `worktree-start.ts`: the siblings of the new worktree, found in the core's own registry by the folder id the core resolved for the move. No approval is compared, and the core registers the new one.
            ["acp/move/apply.ts", 2],
            // A server's approvals are its own list, matched by text: a server has no worktrees here.
            ["acp/servers.ts", 1],
            // The window's setup-script card names an approved folder by its id; its path is looked up in the core's own list. No session's folder is judged.
            ["acp/setup/worktree-setup.ts", 1],
            // The tests' stand-in for the core's registry: no app code.
            ["acp/testing/move-core.ts", 2],
            // The removal looks up a registered worktree and the approval of its folder in the core's own list, by the ids the window sent, and whether another worktree of that folder is left.
            ["acp/worktree-registry.ts", 3],
            // The siblings of a thread's worktree, found in the core's own registry by the folder id its start command carries: no approval is compared, and the core registers the new one.
            // And whether the approval the core judged the start by is still in its list after the fetch: it is of the approved folder itself, by its id, never of a worktree.
            ["acp/worktree-start.ts", 2],
            // A restore the app stopped in is found by the ids the window sent, in the core's own list of folders and their worktrees: no approval is judged here, and the engine's switch and folder lock judge the rest.
            ["device/checkpoint-resume.ts", 2],
            // The question whether a project is trusted is about an approved folder itself, never a worktree: it is found in the core's own list by the id the window sent, or by the approved path a start here was refused for.
            // The same for whether work nobody typed may come to such a folder. And the sessions of one approval are told by the id of what `coveringFor` found for each.
            ["device/index.ts", 5],
            // The window groups the registered worktrees under their folder.
            ["device/window/acp-page.ts", 1],
            // The folder button looks the approval up by the id the page names (a worktree session carries its approved folder's id, so it opens that folder, not the worktree), and re-checks the path on disk.
            ["open-folder.ts", 1],
        ]);
    });
});

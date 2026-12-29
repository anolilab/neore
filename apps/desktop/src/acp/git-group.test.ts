import { describe, expect, it, vi } from "vitest";

import { runInGroup } from "./git-group";
import type { TreeControl } from "./process";

describe("a git that has no group of its own, as on Windows", () => {
    it("has its whole tree ended before a stop returns, since the app may be quitting", async () => {
        const over = new AbortController();
        // A stop that only begins later, as one that first waits for a timer does.
        const tree: TreeControl = {
            afterExit: () => {},
            detached: false,
            killNow: () => {},
            stop: async (child, exited) => {
                await Promise.resolve();
                child.kill("SIGKILL");
                await exited;
            },
        };
        const killTree = vi.fn(async () => {});
        const ended = runInGroup(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            { cwd: process.cwd(), env: process.env, maxOutputBytes: 1024, signal: over.signal, timeoutMs: 60_000 },
            { killTree, tree },
        );

        over.abort();
        expect(killTree).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
        await expect(ended).resolves.toBe("stopped");
    });
});

import type { spawn } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { trackedWorlds } from "../testing/checkpoint-world";

// Every git command the store runs is recorded: a path handed to git is a path git opens again, and may open a link put there since.
const commands: string[][] = [];

vi.mock("node:child_process", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:child_process")>();

    return {
        ...original,
        spawn: ((...args: Parameters<typeof original.spawn>) => {
            commands.push([...((args[1] as string[] | undefined) ?? [])]);

            return original.spawn(...args);
        }) as typeof spawn,
    };
});

const world = trackedWorlds();

describe("how a capture puts files in the store", () => {
    it("writes the bytes it read and judged, and never hands git a path to open again", async () => {
        const made = world();

        made.write("a.txt", "one\n");
        made.write("src/b.txt", "two\n");

        const event = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        expect(event).toMatchObject({ fileCount: 2, status: "recorded" });
        expect(commands.length).toBeGreaterThan(0);
        expect(commands.flat()).not.toContain("--stdin-paths");
        expect(commands.flat()).not.toContain("hash-object");
    });
});

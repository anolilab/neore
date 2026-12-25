/** A save that lands between the last look at a file and its deletion, while a failed move is undone (`worktree.ts#removeUnchanged`). */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { makeMoveWorld, useMoveHome } from "../testing/move-world";

const race = vi.hoisted(() => {
    return { after: undefined as ((from: string) => void) | undefined, before: undefined as ((from: string) => void) | undefined };
});

vi.mock("node:fs/promises", async (original) => {
    const real = await original<typeof import("node:fs/promises")>();

    return {
        ...real,
        rename: async (from: Buffer | string, to: Buffer | string) => {
            race.before?.(String(from));
            await real.rename(from, to);
            race.after?.(String(from));
        },
    };
});

useMoveHome();

afterEach(() => {
    race.after = undefined;
    race.before = undefined;
});

const FILE = path.join("docs", "c.md");
const isTheFile = (from: string): boolean => from.endsWith(path.join(".undo", FILE));

/** An apply whose second copy fails, so that its worktree is taken away again. */
const failedMove = async (): Promise<string> => {
    const world = makeMoveWorld();

    world.write("a.txt", "one changed\n");
    world.write("src/b.txt", "two changed\n");

    const plan = await world.plan();

    world.core.hooks.beforeCopy = (relativePath) => {
        if (relativePath === "src/b.txt") {
            throw new Error("io");
        }
    };

    await expect(world.apply(plan)).rejects.toMatchObject({ phrase: "copy_failed" });
    expect(world.core.registered).toHaveLength(1);

    return path.join(world.worktreeAt(), FILE);
};

describe("a save in the instant a file is deleted", () => {
    it.each([
        ["is edited", (at: string) => writeFileSync(at, "saved just then\n")],
        [
            "is replaced",
            (at: string) => {
                writeFileSync(`${at}.new`, "saved just then\n");
                renameSync(`${at}.new`, at);
            },
        ],
    ])("stays when the file %s after the last look at it", async (_name, save) => {
        race.before = (from) => {
            if (!isTheFile(from)) {
                return;
            }

            race.before = undefined;
            save(from);
        };

        expect(readFileSync(await failedMove(), "utf8")).toBe("saved just then\n");
    });

    it("stays when it makes the file again while the old one goes", async () => {
        race.after = (from) => {
            if (!isTheFile(from)) {
                return;
            }

            race.after = undefined;
            writeFileSync(from, "saved just then\n");
        };

        expect(readFileSync(await failedMove(), "utf8")).toBe("saved just then\n");
    });
});

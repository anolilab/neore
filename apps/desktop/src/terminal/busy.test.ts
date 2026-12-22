import { describe, expect, it } from "vitest";

import { anyShellBusy } from "./busy.js";

describe("anyShellBusy", () => {
    it("is idle with every shell at its prompt", async () => {
        await expect(anyShellBusy([10, 20], "linux", async () => "   10    10\n   20    20\n")).resolves.toBe(false);
    });

    it("is busy when another process group has the terminal", async () => {
        await expect(anyShellBusy([10, 20], "darwin", async () => "10 10\n20 33\n")).resolves.toBe(true);
    });

    it("is busy on Windows when a shell has a child", async () => {
        await expect(anyShellBusy([10], "win32", async () => "1\r\n")).resolves.toBe(true);
        await expect(anyShellBusy([10], "win32", async () => "0\r\n")).resolves.toBe(false);
    });

    it("reads a failed check as busy", async () => {
        await expect(
            anyShellBusy([10], "linux", async () => {
                throw new Error("no ps");
            }),
        ).resolves.toBe(true);
    });
});

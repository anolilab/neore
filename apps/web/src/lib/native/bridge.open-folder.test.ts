/**
 * The page side of opening a thread's folder: both calls are inert without the shell's `open-folder` capability, send ids only, and
 * turn anything unexpected into the generic answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { listOpenTargets, openFolder } from "./bridge";

const install = (native: Record<string, unknown>): void => {
    Object.assign(globalThis, {
        neoreNative: { notify: vi.fn(), onCompose: vi.fn(), takePendingCompose: vi.fn(), ...native },
    });
};

const REQUEST = { deviceId: "d1", folderId: "a1".repeat(8), target: "vscode" };

afterEach(() => {
    delete (globalThis as { neoreNative?: unknown }).neoreNative;
});

describe("listOpenTargets", () => {
    it("is empty in a browser and without the capability, without calling the shell", async () => {
        expect(await listOpenTargets("d1")).toStrictEqual([]);

        const list = vi.fn(async () => [{ id: "files", label: "File manager" }]);

        install({ capabilities: ["notifications"], listOpenTargets: list });
        expect(await listOpenTargets("d1")).toStrictEqual([]);
        expect(list).not.toHaveBeenCalled();
    });

    it("asks the shell about the computer's id alone and keeps only well-formed entries", async () => {
        const list = vi.fn(async () => [{ id: "files", label: "File manager" }, { id: 7 }, null, { id: "zed", label: "Zed", command: "x" }]);

        install({ capabilities: ["open-folder"], listOpenTargets: list });

        expect(await listOpenTargets("d1")).toStrictEqual([
            { id: "files", label: "File manager" },
            { command: "x", id: "zed", label: "Zed" },
        ]);
        expect(list).toHaveBeenCalledWith({ deviceId: "d1" });
    });

    it("is empty when the shell throws or answers something that is not a list", async () => {
        install({
            capabilities: ["open-folder"],
            listOpenTargets: vi.fn(async () => {
                throw new Error("untrusted");
            }),
        });
        expect(await listOpenTargets("d1")).toStrictEqual([]);

        install({ capabilities: ["open-folder"], listOpenTargets: vi.fn(async () => "nope") });
        expect(await listOpenTargets("d1")).toStrictEqual([]);
    });
});

describe("openFolder", () => {
    it("is false in a browser and without the capability, without calling the shell", async () => {
        expect(await openFolder(REQUEST)).toBe(false);

        const open = vi.fn(async () => {
            return { ok: true };
        });

        install({ capabilities: ["notifications"], openFolder: open });
        expect(await openFolder(REQUEST)).toBe(false);
        expect(open).not.toHaveBeenCalled();
    });

    it("sends the three ids and answers the shell's result", async () => {
        const open = vi.fn(async () => {
            return { ok: true };
        });

        install({ capabilities: ["open-folder"], openFolder: open });

        expect(await openFolder(REQUEST)).toStrictEqual({ ok: true });
        expect(open).toHaveBeenCalledWith(REQUEST);
    });

    it("passes a known refusal through, reads an unknown one as the generic one, and is false when the call throws", async () => {
        install({
            capabilities: ["open-folder"],
            openFolder: vi.fn(async () => {
                return { ok: false, reason: "folder-gone" };
            }),
        });
        expect(await openFolder(REQUEST)).toStrictEqual({ ok: false, reason: "folder-gone" });

        install({
            capabilities: ["open-folder"],
            openFolder: vi.fn(async () => {
                return { ok: false, reason: "ENOENT /home/me/work" };
            }),
        });
        expect(await openFolder(REQUEST)).toStrictEqual({ ok: false, reason: "failed" });

        install({
            capabilities: ["open-folder"],
            openFolder: vi.fn(async () => {
                throw new Error("untrusted");
            }),
        });
        expect(await openFolder(REQUEST)).toBe(false);
    });
});

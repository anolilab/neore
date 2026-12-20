import { describe, expect, it } from "vitest";

import { readFolderId, readPreviewRequest, readSshAlias, readWorktreeId } from "./validate";

describe("the ids of a folder and a worktree", () => {
    it("are the core's own shapes and nothing else", () => {
        expect(readFolderId("0123456789abcdef")).toBe("0123456789abcdef");
        expect(readWorktreeId("0a1b2c3d")).toBe("0a1b2c3d");

        for (const bad of ["", "0123456789ABCDEF", "0123456789abcde", "/home/me", "../0123456789abcdef", 1, undefined, null]) {
            expect(() => readFolderId(bad)).toThrow("folder is invalid");
        }

        for (const bad of ["", "0A1B2C3D", "0a1b2c3", "0a1b2c3de", "../../etc", 8, undefined, null]) {
            expect(() => readWorktreeId(bad)).toThrow("worktree is invalid");
        }
    });
});

describe("readSshAlias", () => {
    it("accepts a literal alias with a ! that is not leading", () => {
        expect(readSshAlias("build!legacy")).toBe("build!legacy");
    });

    it("rejects a leading !, whitespace, wildcards and control characters", () => {
        for (const alias of ["!build", "a b", "web-*", "a?", "a\u{7}b"]) {
            expect(() => readSshAlias(alias)).toThrow("sshAlias is invalid");
        }
    });
});

describe("readPreviewRequest", () => {
    it("takes the process the list gave and a port, and nothing that names an address", () => {
        expect(readPreviewRequest(30, "Mon Nov 3 10:00:00 2026", "vite", 5173)).toEqual({ name: "vite", pid: 30, port: 5173, startedAt: "Mon Nov 3 10:00:00 2026" });
    });

    it("rejects a port that is not an integer in range, and a process that is not a listed one", () => {
        for (const port of [0, 65_536, 5173.5, -1, "5173", undefined, NaN]) {
            expect(() => readPreviewRequest(30, "Mon Nov 3 10:00:00 2026", "vite", port)).toThrow("port is invalid");
        }

        expect(() => readPreviewRequest(1, "x", "vite", 5173)).toThrow("process is invalid");
        expect(() => readPreviewRequest(30, 5, "vite", 5173)).toThrow();
    });
});

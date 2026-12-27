import { describe, expect, it } from "vitest";

import { readAcpUpdate, readFolderId, readPreviewRequest, readQuestionAnswers, readSettingsUpdate, readSshAlias, readWorktreeId } from "./validate";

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

describe("the answers the local window sends for a form question", () => {
    it("takes a short list of id and value of the shapes the core knows", () => {
        expect(
            readQuestionAnswers([
                { id: "f0", value: "x" },
                { id: "f1", value: 2.5 },
                { id: "f2", value: false },
                { id: "f3", value: [0, 2] },
            ]),
        ).toEqual([
            { id: "f0", value: "x" },
            { id: "f1", value: 2.5 },
            { id: "f2", value: false },
            { id: "f3", value: [0, 2] },
        ]);
        expect(readQuestionAnswers([])).toEqual([]);
        expect(readQuestionAnswers([{ id: "f0", value: "😀".repeat(2000) }])).toHaveLength(1);
    });

    it.each([
        ["not a list", "x"],
        [
            "too many",
            Array.from({ length: 11 }, (_, index) => {
                return { id: `f${String(index)}`, value: true };
            }),
        ],
        ["an entry that is not a record", ["f0"]],
        ["an extra key", [{ extra: 1, id: "f0", value: "x" }]],
        ["an id that is not text", [{ id: 1, value: "x" }]],
        ["an id too long", [{ id: "f000", value: "x" }]],
        ["no value", [{ id: "f0" }]],
        ["a null value", [{ id: "f0", value: null }]],
        ["a value that is a record", [{ id: "f0", value: { a: 1 } }]],
        ["a number that is not finite", [{ id: "f0", value: Infinity }]],
        ["a text over 4000 characters", [{ id: "f0", value: "x".repeat(4001) }]],
        ["a text of 4001 UTF-16 units", [{ id: "f0", value: `${"x".repeat(3999)}😀` }]],
        ["picks that are not whole", [{ id: "f0", value: [1.5] }]],
        ["a negative pick", [{ id: "f0", value: [-1] }]],
        ["more than 50 picks", [{ id: "f0", value: Array.from({ length: 51 }, (_, index) => index) }]],
    ])("refuses %s", (_name, value) => {
        expect(() => readQuestionAnswers(value)).toThrow("device:");
    });
});

describe("the size cap of a settings or agent update", () => {
    // 100,000 of "é" are 100,000 UTF-16 units and 200,000 bytes: under a 256 KiB cap by length, over it by size once two such fields are sent.
    const wide = { other: "é".repeat(100_000), value: "é".repeat(100_000) };

    it("counts bytes, so a field of two-byte characters is not let past the cap", () => {
        expect(() => readSettingsUpdate(wide)).toThrow("too large");
        expect(() => readAcpUpdate({ op: "setEnv", ...wide })).toThrow("too large");
    });

    it("lets an update of plain text up to the cap through", () => {
        expect(readSettingsUpdate({ value: "a".repeat(200_000) })).toContain("a");
    });
});

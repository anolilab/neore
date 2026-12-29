import { describe, expect, it } from "vitest";

import type { Stamp } from "./types";
import { coreWriter, expectText, WriteRefused } from "./writer";

const stamp: Stamp = { dev: "1", ino: "2", kind: "file", mtimeNs: "3", size: 4 };

describe("what crosses to the core's writer", () => {
    it("writes an expectation as the JSON the core reads (the same literal is pinned in `fs/writer/tests.rs`)", () => {
        expect(expectText("any")).toBe("any");
        expect(expectText("absent")).toBe("absent");
        expect(expectText({ is: stamp })).toBe('{"dev":"1","ino":"2","kind":"file","mtimeNs":"3","size":4}');
    });

    it("passes the ids and the expectation, reads a stamp back, and turns the core's fixed word into a refusal", () => {
        const calls: unknown[][] = [];
        const writer = coreWriter(
            {
                checkpointPutBack: (...args) => {
                    calls.push(args);

                    return true;
                },
                checkpointRemove: () => undefined,
                checkpointRemoveEmptyDir: () => undefined,
                checkpointStat: (...args) => {
                    calls.push(args);

                    return JSON.stringify(stamp);
                },
                checkpointWriteFile: () => {
                    throw new Error("changed");
                },
                checkpointWriteLink: () => undefined,
            },
            { folderId: "f1", worktreeId: "0a1b2c3d" },
        );

        expect(writer.stat("a/b.txt")).toEqual(stamp);
        expect(writer.putBack("a/b.txt", stamp, true)).toBe(true);
        expect(calls).toEqual([
            ["f1", "0a1b2c3d", "a/b.txt"],
            ["f1", "0a1b2c3d", "a/b.txt", expectText({ is: stamp }), true],
        ]);
        expect(() => writer.writeFile("a/b.txt", Buffer.from("x"), false, { is: stamp })).toThrow(WriteRefused);
        expect(() => writer.writeFile("a/b.txt", Buffer.from("x"), false, "any")).toThrow("changed");
    });
});

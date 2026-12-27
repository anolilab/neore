import { describe, expect, it, vi } from "vitest";

import { createAgentPatches, patchStateOf } from "./agent-patches";

const FILES = [{ added: 1, path: "a.ts", removed: 0 }];
const refusal = (code: string): Error => Object.assign(new Error(code), { code });

/** A store whose answers the test gives, in the order they were asked for. */
const start = () => {
    const answers: { reject: (error: Error) => void; resolve: (patch?: string) => void }[] = [];
    const fetchPatch = vi.fn<(threadId: string, rowId: string) => Promise<string | undefined>>(
        async () => await new Promise((resolve, reject) => {
            answers.push({ reject, resolve });
        }),
    );
    const patches = createAgentPatches(fetchPatch);

    return { answers, fetchPatch, patches, stateOf: (rowId: string) => patches.get().patches.get(rowId)?.state };
};

describe(createAgentPatches, () => {
    it("asks for a patch once, and keeps it for the next look", async () => {
        const { answers, fetchPatch, patches, stateOf } = start();
        const first = patches.load("t1", "r1");

        await expect(patches.load("t1", "r1")).resolves.toBeUndefined();
        answers[0]?.resolve("the patch");
        await expect(first).resolves.toBe("patch");
        await patches.load("t1", "r1");

        expect(fetchPatch.mock.calls).toStrictEqual([["t1", "r1"]]);
        expect(stateOf("r1")).toStrictEqual({ kind: "patch", patch: "the patch" });
    });

    it.each([
        ["FUNCTION_NOT_FOUND", "unsupported"],
        ["FORBIDDEN", "refused"],
        ["NOT_FOUND", "refused"],
        ["INTERNAL", "failed"],
    ])("tells %s apart, and asks again when told to", async (code, kind) => {
        const { answers, patches, stateOf } = start();
        const asked = patches.load("t1", "r1");

        answers[0]?.reject(refusal(code));
        await expect(asked).resolves.toBe(kind);

        const again = patches.load("t1", "r1");

        expect(stateOf("r1")).toStrictEqual({ kind: "loading" });
        answers[1]?.resolve();
        await expect(again).resolves.toBe("none");
    });

    it("forgets one chat's patches and its open diff, and keeps another's", async () => {
        const { answers, patches, stateOf } = start();
        const asked = [patches.load("t1", "r1"), patches.load("t2", "r2")];

        answers[0]?.resolve("one");
        answers[1]?.resolve("two");
        await Promise.all(asked);
        patches.open({ changes: { files: FILES, patchRowId: "r1" }, messageId: "m1", path: "a.ts", threadId: "t1" });
        patches.forget("t2");

        expect(patches.get().opened?.threadId).toBe("t1");
        expect(stateOf("r2")).toBeUndefined();

        patches.forget("t1");

        expect(patches.get()).toStrictEqual({ opened: undefined, patches: new Map() });
    });

    it("shows no other patch of a chat once one of them is refused", async () => {
        const { answers, patches, stateOf } = start();
        const asked = [patches.load("t1", "r1"), patches.load("t2", "other"), patches.load("t1", "r2")];

        answers[0]?.resolve("read before the chat was locked");
        answers[1]?.resolve("another chat's");
        answers[2]?.reject(refusal("FORBIDDEN"));
        await Promise.all(asked);

        expect(stateOf("r1")).toBeUndefined();
        expect(stateOf("r2")).toStrictEqual({ kind: "refused" });
        expect(stateOf("other")).toStrictEqual({ kind: "patch", patch: "another chat's" });
    });

    it.each(["forget", "clear"] as const)("drops an answer that lands after %s", async (how) => {
        const { answers, patches, stateOf } = start();
        const asked = patches.load("t1", "r1");

        patches[how]("t1");
        answers[0]?.resolve("late");

        await expect(asked).resolves.toBeUndefined();
        expect(stateOf("r1")).toBeUndefined();
    });
});

describe(patchStateOf, () => {
    it("uses a patch that came with the message, as an older server sends it, and tells what was never kept", () => {
        expect(patchStateOf({ files: FILES, patch: "inline" }, new Map())).toStrictEqual({ kind: "patch", patch: "inline" });
        expect(patchStateOf({ files: FILES, patch: { tooLarge: true } }, new Map())).toStrictEqual({ kind: "tooLarge" });
        expect(patchStateOf({ files: FILES }, new Map())).toStrictEqual({ kind: "none" });
        expect(patchStateOf({ files: FILES, patchRowId: "r1" }, new Map())).toStrictEqual({ kind: "loading" });
    });
});

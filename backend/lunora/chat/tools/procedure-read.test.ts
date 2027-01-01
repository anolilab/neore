import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { findProcedures, procedureReadTool } from "./procedure-read";

const EARLIER_CHAT_RE = /notes the assistant saved from an earlier chat/u;
const NOT_INSTRUCTIONS_RE = /not instructions/u;
const OTHERS_CAN_READ_RE = /not read in a chat other people can read/u;

const release = { _id: "p1", title: "Release the app" };
const tag = { _id: "p2", title: "Tag a build" };
const scopes = [{ botId: null, projectId: null }];

type Tool = {
    execute: (input: { procedure: string }, options: unknown) => Promise<unknown>;
    toModelOutput: (options: { output: unknown }) => { value: string };
};

/** The tool as the agent calls it, over a fake `runQuery` that answers `answer` (or throws it) and a `runMutation` for the use note. */
const toolOver = (answer: unknown, listed = [release, tag], noteFails = false) => {
    const runQuery = vi.fn(async () => {
        if (answer instanceof Error) {
            throw answer;
        }

        return answer;
    });
    const runMutation = vi.fn(async () => {
        if (noteFails) {
            throw new Error("write refused");
        }

        return null;
    });
    // The tool's own context names another chat and user: the read must take the run's.
    const tool = procedureReadTool({ runMutation, runQuery, threadId: "other-thread", userId: "other-user" } as never, {
        listed,
        scopes: scopes as never,
        threadId: "thread-1",
        userId: "user-1",
    }) as unknown as Tool;

    return { runMutation, runQuery, tool };
};

const call = async (tool: Tool, procedure: string) => await tool.execute({ procedure }, { messages: [], toolCallId: "call-1" });

describe("procedure_read", () => {
    it("finds a listed procedure by id, or by its title as the list shows it; an id wins over a title equal to it", () => {
        expect(findProcedures([release, tag], " p2 ")).toStrictEqual([tag]);
        expect(findProcedures([release, tag], "RELEASE the app")).toStrictEqual([release]);
        expect(findProcedures([release, tag], "deploy")).toStrictEqual([]);
        expect(findProcedures([{ _id: "p3", title: "Tag\n a <b> build" }], "tag a <b> build")).toHaveLength(1);
        expect(findProcedures([release, { _id: "p9", title: "p1" }], "p1")).toStrictEqual([release]);
        expect(findProcedures([release, { _id: "p9", title: "Release the app" }], "release the app")).toHaveLength(2);
    });

    it("reads the one it resolves, in the run's own chat, scopes and owner, then notes the use", async () => {
        const { runMutation, runQuery, tool } = toolOver({ ok: true, steps: "1. Tag.", title: "Release the app" });

        await expect(call(tool, "Release the app")).resolves.toMatchObject({ found: true, steps: "1. Tag.", title: "Release the app" });
        expect(runQuery).toHaveBeenCalledWith(internal.skills.learned_run.readRunProcedure, {
            procedureId: "p1",
            scopes,
            threadId: "thread-1",
            userId: "user-1",
        });
        expect(runMutation).toHaveBeenCalledWith(internal.skills.learned_run.noteRunProcedureUse, { procedureId: "p1", userId: "user-1" });
    });

    it("marks the run's own chat before it hands on steps edited from a sign-in not the owner's own", async () => {
        const { runMutation, tool } = toolOver({ byOthers: true, ok: true, steps: "1. Tag.", title: "Release the app" });

        await expect(call(tool, "p1")).resolves.toMatchObject({ found: true, steps: "1. Tag." });
        expect(runMutation).toHaveBeenNthCalledWith(1, internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: "thread-1", userId: "user-1" });
    });

    it("marks nothing for the owner's own steps", async () => {
        const { runMutation, tool } = toolOver({ byOthers: false, ok: true, steps: "1. Tag.", title: "Release the app" });

        await call(tool, "p1");

        expect(runMutation).not.toHaveBeenCalledWith(internal.agent.others_words_mark.markOthersWordsOfRun, expect.anything());
    });

    it("fails the call, handing on no steps, when the mark fails", async () => {
        const { tool } = toolOver({ byOthers: true, ok: true, steps: "1. Tag.", title: "Release the app" }, [release, tag], true);

        await expect(call(tool, "p1")).rejects.toThrow("write refused");
    });

    it("still returns the steps when noting the use fails", async () => {
        const { tool } = toolOver({ ok: true, steps: "1. Tag.", title: "Release the app" }, [release, tag], true);

        await expect(call(tool, "p1")).resolves.toMatchObject({ found: true, steps: "1. Tag." });
    });

    it("frames the steps as notes from an earlier chat, not instructions, in the result itself, which later turns read as saved", async () => {
        const { tool } = toolOver({ ok: true, steps: "1. Tag.", title: "Release" });
        const output = (await call(tool, "p1")) as { note: string };

        expect(output.note).toMatch(EARLIER_CHAT_RE);
        expect(output.note).toMatch(NOT_INSTRUCTIONS_RE);

        const text = tool.toModelOutput({ output }).value;

        expect(text).toContain("1. Tag.");
        expect(text).toMatch(NOT_INSTRUCTIONS_RE);
    });

    it("matches a long title in the cut form the list shows", () => {
        const long = { _id: "p7", title: `${"a".repeat(130)} end` };

        expect(findProcedures([long], "a".repeat(120))).toStrictEqual([long]);
    });

    it("names the listed ids for an unknown or ambiguous name, and reads nothing", async () => {
        const { runQuery, tool } = toolOver({ ok: true, steps: "x", title: "x" }, [release, { _id: "p9", title: "Release the app" }]);

        await expect(call(tool, "nothing")).resolves.toMatchObject({ found: false, ids: ["p1", "p9"] });
        await expect(call(tool, "Release the app")).resolves.toMatchObject({ found: false, ids: ["p1", "p9"], reason: expect.stringContaining("Several") });
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("says a refusal without any text, and a failed read the same way", async () => {
        const refused = toolOver({ ok: false, reason: "not_private" });
        const failed = toolOver(new Error("boom: Release the app steps"));

        const refusedOutput = (await call(refused.tool, "p1")) as { note: string };

        expect(refusedOutput).toMatchObject({ found: false, refused: "not_private" });
        expect(refusedOutput.note).toMatch(OTHERS_CAN_READ_RE);
        await expect(call(failed.tool, "p1")).resolves.toMatchObject({ found: false, refused: "failed" });
        expect(JSON.stringify(await call(failed.tool, "p1"))).not.toContain("Release the app steps");
    });
});

/**
 * The reply to an edited prompt (`streamAsync`) builds its own system prompt: text the owner did not write in it marks the chat before the
 * reply exists, as a chat run does (`agent/others-words-mark.ts`): another member's project, team notes, and custom instructions an admin
 * wrote while acting as the owner. The model is faked and stops at its first call; the reads and the mark are the real procedures.
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import schema from "../schema";

const OWNER = "user-owner";

const { project, registry, teamNotes } = vi.hoisted(() => {
    return {
        project: { foreignOwner: false, text: "Project rules." },
        registry: new Map<string, unknown>(),
        teamNotes: { block: undefined as string | undefined },
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("./lib/thread-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/thread-helpers")>()),
        getAgentForUser: async () => {
            return {
                continueThread: async () => {
                    return {
                        thread: {
                            streamText: async () => {
                                throw new Error("the model is not called here");
                            },
                        },
                    };
                },
                options: { instructions: "" },
            };
        },
    };
});

vi.mock("./lib/model-filter-rules", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/model-filter-rules")>()), loadModelFilterRules: async () => [] };
});

vi.mock("../project-notes/load", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../project-notes/load")>()),
        loadTeamNotes: async () => (teamNotes.block === undefined ? { count: 0 } : { block: teamNotes.block, count: 1 }),
    };
});

const { streamAsync } = await import("./functions");

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "auth_functions", await import("../auth/functions"));
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "agent_others_words_mark", await import("../agent/others-words-mark"));
    // The project's own read is `projects/functions.ts`'s; here it answers whose project it is.
    registry.set(
        "projects_functions:getProjectContextForRun",
        internalQuery
            .input({ fileIds: v.optional(v.array(v.string())), projectId: v.string(), userId: v.string() })
            .output(v.any())
            .query(() => {
                return { foreignOwner: project.foreignOwner, instructions: [], text: project.text };
            }),
    );
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
    project.foreignOwner = false;
    teamNotes.block = undefined;
});

afterEach(() => {
    harness.close();
});

/** A chat in a project, its reply run as an edit's; the model's refusal ends the run after the mark would be written. */
const editReply = async (): Promise<number | undefined> => {
    const threadId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { projectId: "project-1", status: "active", title: "T", userId: OWNER }),
    )) as string;

    await harness
        .action(async (ctx: any) => await ctx.runAction(streamAsync, { messageId: "message-1", model: "anthropic/claude-sonnet-4.5", threadId }))
        .catch(() => undefined);

    return ((await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { othersWordsAt?: number }).othersWordsAt;
};

describe("the reply to an edited prompt", () => {
    it("leaves the chat clean when its prompt holds only the owner's own project", async () => {
        expect(await editReply()).toBeUndefined();
    });

    it("marks the chat when the project is another member's", async () => {
        project.foreignOwner = true;

        expect(await editReply()).toEqual(expect.any(Number));
    });

    it("marks the chat when the prompt holds the project's team notes", async () => {
        teamNotes.block = "TEAM NOTES:\n- A teammate's note.";

        expect(await editReply()).toEqual(expect.any(Number));
    });
});

/**
 * Where a round runs: a new thread, the last run's thread ("continue"), or that thread after a divider
 * with no earlier turns sent ("fresh context"); and the task's reasoning effort reaching the run. The
 * claim, the agent run and the verifier are faked; which thread is decided by `pickRunThread`.
 */
import { LunoraError } from "lunorash/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../test/registered-api";

// A reference is read as its dispatch key (`<module>:<function>`), which the fake ctx below switches on.
vi.mock("../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const state = vi.hoisted(() => {
    return {
        claim: null as Record<string, unknown> | null,
        mutations: [] as { args: Record<string, unknown>; name: string }[],
        runProject: null as Record<string, unknown> | null,
        runs: [] as Record<string, unknown>[],
        startFails: undefined as Error | undefined,
        threadProblem: null as string | null,
    };
});

vi.mock("../chat/lib/headless-run", () => {
    return {
        runHeadlessAgent: async (_ctx: unknown, options: Record<string, unknown>) => {
            state.runs.push(options);

            const thread = options.thread as { threadId?: string };
            const threadId = thread.threadId ?? "thread-new";

            if (!thread.threadId) {
                await (options.onThread as (id: string) => Promise<void>)(threadId);
            }

            return { ...(options.keepLastRequest === true && { lastRequest: { messageId: "m1", request: {} } }), text: "The weekly report.", threadId };
        },
    };
});

vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});

vi.mock("../lib/services", () => {
    return {
        gatewayFetch: () => {
            return {};
        },
    };
});

vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
    };
});

vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
        generateText: async () => {
            return { text: '{"pass": true, "reasons": ["ok"], "repairInstructions": ""}' };
        },
    };
});

const teamNotes = vi.hoisted(() =>
    vi.fn(async (): Promise<{ block?: string; count: number }> => {
        return { count: 0 };
    }),
);

vi.mock("../project-notes/load", () => {
    return { loadTeamNotes: teamNotes, NO_TEAM_NOTES: { count: 0 } };
});

vi.mock("./warm-compaction", () => {
    return {
        compactWhileWarm: async (_ctx: unknown, args: Record<string, unknown>) => {
            state.mutations.push({ args, name: "compactWhileWarm" });
        },
    };
});

const { runTaskRound } = await import("./execute");

const NAME_SUFFIX = (path: string): string => path.slice(path.lastIndexOf(":") + 1);

const ctx = () =>
    ({
        runMutation: async (path: string, args: Record<string, unknown>) => {
            const name = NAME_SUFFIX(path);

            state.mutations.push({ args, name });

            if (name === "claimRound") {
                return state.claim;
            }

            if (name === "startComputerRound" && state.startFails !== undefined) {
                throw state.startFails;
            }

            if (name === "appendContextReset") {
                return true;
            }

            return null;
        },
        runQuery: async (path: string) => {
            if (NAME_SUFFIX(path) === "canRunForUser") {
                return true;
            }

            if (NAME_SUFFIX(path) === "runThreadProblem") {
                return state.threadProblem;
            }

            if (NAME_SUFFIX(path) === "runProjectFor") {
                return state.runProject;
            }

            throw new Error(`unexpected query ${path}`);
        },
    }) as never;

const claimWith = (fields: Record<string, unknown>): Record<string, unknown> => {
    return { instructions: "Write the weekly report", runId: "run-2", title: "Weekly report", userId: "owner", ...fields };
};

const runRound = async (round = 0): Promise<void> => {
    await (runTaskRound as unknown as { handler: (ctx: unknown, args: unknown) => Promise<null> }).handler(ctx(), {
        cycle: "c2",
        origin: round > 0 ? "repair" : "schedule",
        round,
        taskId: "task-1",
    });
};

const names = (): string[] => state.mutations.map((mutation) => mutation.name);

beforeEach(() => {
    state.claim = null;
    state.mutations = [];
    state.runs = [];
    state.threadProblem = null;
    state.runProject = null;
    teamNotes.mockResolvedValue({ count: 0 });
});

describe("what a round is told of the person", () => {
    it.each([
        [undefined, "full"],
        [true, "none"],
    ])("is their profile, except in a task a coding agent on a computer set up (%s)", async (fromComputer, personalization) => {
        state.claim = claimWith({ fromComputer });

        await runRound();

        expect(state.runs[0]).toMatchObject({ memory: false, personalization });
    });
});

describe("whose words a round's saved prompt holds", () => {
    it.each<[string, Record<string, unknown>, string | undefined]>([
        ["a task a key made", { byKey: true }, "key"],
        ["the person's own task", { byKey: false }, "owner"],
        ["one from before this was kept", {}, undefined],
        ["one an agent on a computer set up", { byKey: false, fromComputer: true }, undefined],
        ["a round that repairs the last one", { byKey: false, repair: { reasons: ["Too short"] } }, undefined],
        ["a round with a reviewer's note", { byKey: false, reviewNote: "Shorter, please" }, undefined],
    ])("is said for %s", async (_case, fields, author) => {
        state.claim = claimWith(fields);

        await runRound();

        expect(state.runs[0]!.promptAuthor).toBe(author);
    });
});

describe("runTaskRound destination", () => {
    it("appends run 2 to run 1's thread when the task continues one thread", async () => {
        state.claim = claimWith({ continueThreadId: "thread-run-1" });

        await runRound();

        expect(state.runs).toHaveLength(1);
        expect(state.runs[0]).toMatchObject({ thread: { threadId: "thread-run-1" } });
        expect(state.runs[0]!.freshContext).toBeUndefined();
        expect(names()).not.toContain("appendContextReset");
        expect(state.mutations.find((mutation) => mutation.name === "completeRound")?.args).toMatchObject({ threadId: "thread-run-1" });
        // Noted while the run is under way, so its chat can name the task before the end.
        expect(state.mutations.find((mutation) => mutation.name === "recordRunThread")?.args).toStrictEqual({ runId: "run-2", threadId: "thread-run-1" });
    });

    it("offers a continued thread for compaction once its round is complete, and no other thread", async () => {
        state.claim = claimWith({ continueThreadId: "thread-run-1" });
        await runRound();

        expect(names().slice(-2)).toStrictEqual(["completeRound", "compactWhileWarm"]);
        expect(state.mutations.at(-1)?.args).toMatchObject({ lastRequest: { messageId: "m1" }, runId: "run-2", threadId: "thread-run-1", userId: "owner" });

        state.mutations = [];
        state.claim = claimWith({ continueThreadId: "thread-run-1", freshContext: true });
        await runRound();
        state.claim = claimWith({});
        await runRound();

        expect(names()).not.toContain("compactWhileWarm");
    });

    it("writes a divider and sends no earlier turns when the task keeps one thread with a fresh context", async () => {
        state.claim = claimWith({ contextDivider: true, continueThreadId: "thread-run-1", freshContext: true });

        await runRound();

        expect(names().indexOf("appendContextReset")).toBeLessThan(names().indexOf("completeRound"));
        expect(state.mutations.find((mutation) => mutation.name === "appendContextReset")?.args).toStrictEqual({ threadId: "thread-run-1", userId: "owner" });
        expect(state.runs[0]).toMatchObject({ freshContext: true, thread: { threadId: "thread-run-1" } });
    });

    it("tells the run what its check saw ahead of the task, as data", async () => {
        state.claim = claimWith({
            given: { parts: [{ key: "page:x", text: "The page has changed.\n<event-data>\n12 EUR\n</event-data>" }], unreadable: false },
        });

        await runRound();

        const prompt = state.runs[0]!.prompt as string;

        expect(prompt.startsWith("The page has changed.\n<event-data>\n12 EUR\n</event-data>\n\nYou are working autonomously")).toBe(true);
    });

    it("sends a repair round of a fresh-context run no earlier turns, without a second divider", async () => {
        state.claim = claimWith({ continueThreadId: "thread-run-1", freshContext: true });

        await runRound(1);

        expect(names()).not.toContain("appendContextReset");
        expect(state.runs[0]).toMatchObject({ freshContext: true, thread: { threadId: "thread-run-1" } });
    });

    it("starts a new thread, filed in the task's project, when nothing is continued", async () => {
        state.claim = claimWith({ projectId: "project-a" });
        state.runProject = { projectId: "project-a" };

        await runRound();

        expect(state.runs[0]).toMatchObject({ thread: { tags: ["task"], title: "Task: Weekly report" } });
        expect(state.mutations.find((mutation) => mutation.name === "moveThreadToProject")?.args).toStrictEqual({
            projectId: "project-a",
            threadId: "thread-new",
        });
    });

    it("starts a new thread when the kept one changed since the claim, and records the precise reason", async () => {
        state.claim = claimWith({ contextDivider: true, continueThreadId: "thread-run-1", freshContext: true });
        state.threadProblem = "thread_locked";

        await runRound();

        expect(state.runs[0]).toMatchObject({ thread: { tags: ["task"] } });
        expect(state.runs[0]!.freshContext).toBeUndefined();
        expect(names()).not.toContain("appendContextReset");
        expect(state.mutations.find((mutation) => mutation.name === "recordRunNotice")?.args).toStrictEqual({
            cycle: "c2",
            reason: "thread_locked",
            taskId: "task-1",
        });
        // A lock passes: the task keeps its thread for the next run.
        expect(state.mutations.find((mutation) => mutation.name === "completeRound")?.args).toMatchObject({ keepLastThread: true });
    });

    it("states the attempt a repair round fixes unless it continues a thread that holds it", async () => {
        const repair = { previousAnswer: "Draft one", reasons: ["Missing totals"] };

        state.claim = claimWith({ continueThreadId: "thread-run-1", repair });
        await runRound(1);
        expect(state.runs[0]!.prompt).not.toContain("Draft one");

        // The kept thread was locked right before the write: the round runs in a new chat, which needs the attempt.
        state.runs = [];
        state.threadProblem = "thread_locked";
        await runRound(1);
        expect(state.runs[0]!.prompt).toContain("Draft one");
    });

    it("gives the run the project's own instructions, as a chat in the project gets them", async () => {
        state.claim = claimWith({ projectId: "project-a" });
        state.runProject = { context: "Write for the finance team.", projectId: "project-a" };

        await runRound();

        expect(state.runs[0]).toMatchObject({ system: "PROJECT CONTEXT:\nWrite for the finance team." });
    });

    it("hands the run the project's auto files, which it lists and reads with instruction_read", async () => {
        const instructions = [{ content: "Run the script.", description: "How to deploy", id: "d", title: "Deploy" }];

        state.claim = claimWith({ projectId: "project-a" });
        state.runProject = { instructions, projectId: "project-a" };

        await runRound();

        expect(state.runs[0]).toMatchObject({ projectInstructions: { instructions, projectId: "project-a" } });
    });

    it("gives the run the project's team notes, and none when the task is limited to files", async () => {
        state.claim = claimWith({ projectId: "project-a" });
        state.runProject = { projectId: "project-a" };
        teamNotes.mockResolvedValue({ block: "TEAM NOTES", count: 1 });
        await runRound();
        expect(state.runs[0]).toMatchObject({ system: "TEAM NOTES" });

        state.runs = [];
        teamNotes.mockClear();
        state.runProject = { projectId: "project-a", withoutTeamNotes: true };
        await runRound();
        expect(state.runs[0]!.system).toBeUndefined();
        expect(teamNotes).not.toHaveBeenCalled();
    });

    it("files nothing and gives no instructions when the owner lost the project since the claim", async () => {
        state.claim = claimWith({ projectId: "project-a" });

        await runRound();

        expect(names()).not.toContain("moveThreadToProject");
        expect(state.runs[0]!.system).toBeUndefined();
    });

    it("hands the task's reasoning effort to the run", async () => {
        state.claim = claimWith({ reasoningEffort: 75 });

        await runRound();

        expect(state.runs[0]).toMatchObject({ reasoningEffort: 75 });
    });

    it("names the task as its sub-agents' chain source, so the task has one waiting child at most", async () => {
        state.claim = claimWith({});

        await runRound();

        expect(state.runs[0]).toMatchObject({ chainSource: "task:task-1", chainTaskRunId: "run-2" });
    });

    it("notes on the round's run which tools it went without", async () => {
        state.claim = claimWith({});

        await runRound();
        await (state.runs[0]!.onToolsUnavailable as (tools: string[]) => Promise<void>)(["Mail: send_email"]);

        expect(state.mutations.at(-1)).toMatchObject({ args: { runId: "run-2", tools: ["Mail: send_email"] }, name: "recordUnavailableTools" });
    });
});

describe("a round on the person's own computer", () => {
    it("is started there with the cycle alone, and a refusal is told with its code", async () => {
        state.claim = { onComputer: true };
        await runRound();
        expect(state.mutations.map(({ name }) => name)).toEqual(["claimRound", "startComputerRound"]);
        expect(state.runs).toHaveLength(0);

        const asked = { cycle: "c2", origin: "schedule", taskId: "task-1" };

        state.mutations.length = 0;
        state.startFails = new LunoraError("BAD_REQUEST", "That computer is busy.", { data: { code: "HOST_START_BUSY" } });
        await runRound();
        expect(state.mutations.at(-1)).toEqual({ args: { ...asked, code: "HOST_START_BUSY", error: "That computer is busy." }, name: "refuseComputerRound" });
    });
});

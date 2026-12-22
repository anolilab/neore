/**
 * A switch carries where the previous agent's task list stood (`agent/work-state.ts`), driven against the real schema: what the
 * replay reads, where it stops, and what a handoff built from it weighs.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { agentSwitchOf } from "../agent/agent-switch-logic";
import { HANDOFF_BUDGET_TOKENS, handoffTokens } from "../agent/handoff";
import { insertContextResetRow } from "../agent/table-writes";
import { workStateOfPath } from "../agent/work-state";
import { releaseClaim } from "../lib/claim-once";
import schema from "../schema";
import { beginSwitchSummaryHandler, planAgentSwitchHandler, runAgentSwitch, switchThreadAgentHandler, type Summarise } from "./agent-switch";

type Harness = ReturnType<typeof lunoraTest>;

const A = "openai/gpt-4.1-mini";
const B = "google/gemini-2.0-flash-001";

let harness: Harness;
let owner: string;
let threadId: string;
let order = 0;
let nextTask = 0;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body);

const addRow = async (role: "assistant" | "user", value: string) => {
    const message = role === "user" ? { content: value, role } : { content: [{ text: value, type: "text" as const }], role };
    const index = order;

    order += role === "user" ? 0 : 1;

    return await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message,
                order: index,
                status: "success",
                stepOrder: role === "user" ? 0 : 1,
                text: value,
                threadId,
                tool: false,
                userId: owner,
            }),
    );
};

/** A `taskList` result row as the step save stores it (`serializeStepContent`): a tool message holding the tool's raw output. */
const addTaskResult = async (tasks: { id: string; status: string; title: string }[], extra: Record<string, unknown> = {}) => {
    nextTask += 1;

    const echoed = tasks.map((task) => {
        return { createdAt: "x", priority: "medium", updatedAt: "x", ...task };
    });

    return await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: {
                    content: [
                        {
                            input: {},
                            output: { type: "json", value: { message: "ok", tasks: echoed } },
                            toolCallId: `call-${String(nextTask)}`,
                            toolName: "taskList",
                            type: "tool-result",
                        },
                    ],
                    role: "tool",
                },
                order: Math.max(order - 1, 0),
                status: "success",
                stepOrder: 2 + nextTask,
                threadId,
                tool: true,
                userId: owner,
                ...extra,
            }),
    );
};

const summaryCalls = vi.fn<Summarise>();

const runner = {
    runMutation: async (reference: any, args: any) =>
        await run(async (ctx) => {
            switch (reference.__lunoraRef) {
                case "chat_agent_switch:beginSwitchSummary": {
                    return await beginSwitchSummaryHandler(ctx, args);
                }
                case "lib_claim_once:releaseKey": {
                    return await releaseClaim(ctx, args.scope, args.key, args.claimedAt);
                }
                default: {
                    return await switchThreadAgentHandler(ctx, args);
                }
            }
        }),
    runQuery: async (reference: any, args: any) =>
        reference.__lunoraRef === "acp_switch:isHostSwitchSource" ? false : await run(async (ctx) => await planAgentSwitchHandler(ctx, args)),
};

let clicks = 0;

const switchTo = async (mode?: "full" | "portable") => {
    clicks += 1;

    const result = await runAgentSwitch(
        runner,
        { clientId: `click-${String(clicks)}`, ...(mode && { mode }), target: { kind: "model", model: B }, threadId: threadId as never, userId: owner },
        summaryCalls,
    );

    order += result.switched ? 1 : 0;

    return result;
};

const handoffOf = async (): Promise<string | undefined> => {
    const all: any[] = await run(async (ctx) => await ctx.db.query("messages").collect());

    return all.flatMap((row) => agentSwitchOf(row) ?? [])[0]?.handoff;
};

const read = async (options?: Parameters<typeof workStateOfPath>[3]) =>
    await run(async (ctx) => {
        const rows: any[] = await ctx.db.query("messages").collect();
        const leaf = rows.toSorted((a, b) => b.order - a.order || b.stepOrder - a.stepOrder)[0];

        return await workStateOfPath(ctx, threadId as never, leaf, options);
    });

const HELD_AT = /held it at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/u;

const FRONTIER = [
    ["a", "open", "Add the table"],
    ["b", "open", "Write the migration"],
    ["c", "open", "Wire the query"],
    ["d", "open", "Add the page"],
] as const;

/** Four tasks made, two finished, one begun, as the tool echoes them. */
const keepTaskList = async () => {
    await addRow("user", "build the feature");
    await addRow("assistant", "I will keep a task list.");
    await addTaskResult(
        FRONTIER.map(([id, status, title]) => {
            return { id, status: "pending", title: title ?? status };
        }),
    );
    await addRow("assistant", "working on it");
    await addTaskResult([{ id: "a", status: "completed", title: "Add the table (schema.ts)" }]);
    await addTaskResult([{ id: "b", status: "completed", title: "Write the migration" }]);
    await addTaskResult([{ id: "c", status: "in_progress", title: "Wire the query" }]);
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    owner = await run(
        async (ctx) => await ctx.db.insert("user", { createdAt: 1, email: "owner@example.com", emailVerified: true, name: "Owner", updatedAt: 1 }),
    );
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { model: A, status: "active", title: "T", userId: owner }));
    order = 0;
    nextTask = 0;
    clicks = 0;
    summaryCalls.mockReset();
    summaryCalls.mockResolvedValue("A summary of the older turns.");
});

afterEach(() => {
    harness.close();
});

describe("the replay of the task list", () => {
    it("reads the stored echoes of create, complete and update into the frontier", async () => {
        await keepTaskList();

        const { incomplete, state } = await read();

        expect(incomplete).toBe(false);
        expect(state?.entries).toStrictEqual([
            { status: "in_progress", title: "Wire the query" },
            { status: "open", title: "Add the page" },
            { status: "done", title: "Add the table (schema.ts)" },
            { status: "done", title: "Write the migration" },
        ]);
    });

    it("shows nothing for a thread that kept no list, and skips a refused call", async () => {
        await addRow("user", "hello");
        await addRow("assistant", "hi");
        await run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: {
                        content: [
                            {
                                input: {},
                                output: { type: "json", value: { error: "Please provide tasks to create", message: "No tasks provided to create", tasks: [] } },
                                toolCallId: "refused",
                                toolName: "taskList",
                                type: "tool-result",
                            },
                        ],
                        role: "tool",
                    },
                    order: 0,
                    status: "success",
                    stepOrder: 5,
                    threadId,
                    tool: true,
                    userId: owner,
                }),
        );

        expect(await read()).toStrictEqual({ incomplete: false });
    });

    it("skips an echo of a call that did not finish", async () => {
        await addRow("user", "go");
        await addRow("assistant", "ok");
        await addTaskResult([{ id: "a", status: "pending", title: "Never saved" }], { status: "failed" });

        expect(await read()).toStrictEqual({ incomplete: false });
    });

    it("ends at a context reset: what was cleared is not carried", async () => {
        await keepTaskList();
        await run(async (ctx) => await insertContextResetRow(ctx.db, { order: order + 1, threadId: threadId as never, userId: owner }));
        order += 2;
        await addRow("user", "a fresh start");
        await addRow("assistant", "sure");

        expect(await read()).toStrictEqual({ incomplete: false });

        // A list made after the reset is the whole of it.
        await addTaskResult([{ id: "z", status: "pending", title: "After the reset" }]);

        const { state } = await read();

        expect(state?.entries).toStrictEqual([{ status: "open", title: "After the reset" }]);
    });

    it("gives none, and says it was cut short, when the walk stops before the top", async () => {
        await keepTaskList();

        // 120 more rows above the leaf: a walk of one page of 100 cannot reach the list.
        await run(async (ctx) => {
            for (let index = 0; index < 120; index += 1) {
                await ctx.db.insert("messages", {
                    message: { content: [{ text: `later ${index}`, type: "text" }], role: "assistant" },
                    order: order + index,
                    status: "success",
                    stepOrder: 1,
                    text: `later ${index}`,
                    threadId,
                    tool: false,
                    userId: owner,
                });
            }
        });

        expect(await read({ maxPages: 1 })).toStrictEqual({ incomplete: true });

        const whole = await read();

        expect(whole.state).toBeDefined();
    });

    it("gives none when the stored bytes read pass the meter", async () => {
        await keepTaskList();

        expect(await read({ meter: { limit: 1, used: 0 } })).toStrictEqual({ incomplete: true });
    });

    it("follows the branch the thread is on, never an abandoned one", async () => {
        const prompt = (await addRow("user", "build it")) as string;
        const abandoned = (await run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: { content: [{ text: "first try", type: "text" }], role: "assistant" },
                    order: 1,
                    parentMessageId: prompt,
                    status: "success",
                    stepOrder: 1,
                    text: "first try",
                    threadId,
                    tool: false,
                    userId: owner,
                }),
        )) as string;

        await run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: {
                        content: [
                            {
                                input: {},
                                output: { type: "json", value: { message: "ok", tasks: [{ id: "x", status: "pending", title: "On the other branch" }] } },
                                toolCallId: "other",
                                toolName: "taskList",
                                type: "tool-result",
                            },
                        ],
                        role: "tool",
                    },
                    order: 1,
                    parentMessageId: abandoned,
                    status: "success",
                    stepOrder: 2,
                    threadId,
                    tool: true,
                    userId: owner,
                }),
        );

        const kept = (await run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: { content: [{ text: "second try", type: "text" }], role: "assistant" },
                    order: 1,
                    parentMessageId: prompt,
                    status: "success",
                    stepOrder: 1,
                    text: "second try",
                    threadId,
                    tool: false,
                    userId: owner,
                }),
        )) as string;

        await run(async (ctx) => {
            const leaf = await ctx.db.get("messages", kept);

            return await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: kept }).then(() => leaf);
        });

        const state = await run(async (ctx) => await workStateOfPath(ctx, threadId as never, await ctx.db.get("messages", kept)));

        expect(state).toStrictEqual({ incomplete: false });
    });
});

describe("a switch that hands the conversation over", () => {
    it("keeps the rows, and so the list, on a full switch: no handoff text is written", async () => {
        await keepTaskList();

        const result = await switchTo("full");

        expect(result.switched).toBe(true);
        expect(await handoffOf()).toBeUndefined();
    });

    it("carries the list in a portable handoff, which holds the task titles nowhere else", async () => {
        await keepTaskList();
        await addRow("user", "how far are you?");
        await addRow("assistant", "Nearly there.");

        await switchTo("portable");

        const handoff = (await handoffOf()) ?? "";
        const [label, ...lines] = handoff.slice(handoff.indexOf("WORK STATE")).split("\n\n", 1)[0]!.split("\n");

        expect(label).toContain("as the previous agent held it at");
        expect(lines).toStrictEqual([
            "> marked done by the previous agent: Add the table (schema.ts) | Write the migration",
            "> in progress when it stopped (result unknown, verify before redoing): Wire the query",
            "> open: Add the page",
        ]);
        expect(handoff.indexOf("WORK STATE")).toBeLessThan(handoff.indexOf("THE TURNS, VERBATIM"));
        expect(handoff).toContain("> Nearly there.");
        // Only the section names a task: the turns are the text rows alone.
        expect(handoff.split("Wire the query")).toHaveLength(2);
    });

    it("carries none when the list was cleared, or when the thread kept none", async () => {
        await addRow("user", "hi");
        await addRow("assistant", "hello");
        await switchTo("portable");

        expect(await handoffOf()).not.toContain("WORK STATE");
    });

    it("stamps the time the list was last echoed, not the time of the switch", async () => {
        await keepTaskList();
        await switchTo("portable");

        const handoff = await handoffOf();
        const stamp = handoff?.match(HELD_AT)?.[1];
        const rows: any[] = await run(async (ctx) => await ctx.db.query("messages").collect());
        const echoed = Math.max(...rows.filter((row) => row.tool).map((row) => row._creationTime));

        expect(stamp).toBe(new Date(echoed).toISOString().slice(0, 16).replace("T", " "));
    });

    it("marks the thread handed over, which keeps the low-risk quick check off for it", async () => {
        await keepTaskList();
        await switchTo("portable");

        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId as never));

        expect((thread as { hasHandoff?: boolean }).hasHandoff).toBe(true);
    });

    it("stays inside the handoff budget with a summary, a long tail and the section", async () => {
        await keepTaskList();

        for (let index = 0; index < 30; index += 1) {
            await addRow("user", `question ${index} ${"q".repeat(2000)}`);
            await addRow("assistant", `answer ${index} ${"a".repeat(2000)}`);
        }

        await switchTo("portable");

        const handoff = (await handoffOf()) ?? "";

        expect(summaryCalls).toHaveBeenCalledTimes(1);
        expect(handoff).toContain("WORK STATE");
        expect(handoff).toContain("> A summary of the older turns.");
        expect(handoffTokens(handoff)).toBeLessThanOrEqual(HANDOFF_BUDGET_TOKENS);
    });

    it("withholds a title that looks like a secret", async () => {
        await addRow("user", "go");
        await addRow("assistant", "ok");
        await addTaskResult([{ id: "s", status: "pending", title: `Rotate ${["sk", "-proj-", "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY".repeat(2)].join("")} first` }]);
        await switchTo("portable");

        const handoff = (await handoffOf()) ?? "";

        expect(handoff).toContain("> open: [withheld: looked like a secret]");
        expect(handoff).not.toContain("aB3dE5fG7hJ9");
    });

    it("never plans a section into a divider for a switch that needs none", async () => {
        await keepTaskList();

        const plan = await run(
            async (ctx) =>
                await planAgentSwitchHandler(ctx, {
                    clientId: "p",
                    mode: "full",
                    target: { kind: "model", model: B },
                    threadId: threadId as never,
                    userId: owner,
                }),
        );

        expect(plan.workState).toBeUndefined();
    });
});

/**
 * The approval push: the phone's alert names the tool and the teammate, carries the approval's id for approve and deny,
 * and is sent only while the approval is still pending on its chat.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { measureDb } from "../../test/db-cost";
import schema from "../schema";
import { phoneMessage, TOOL_APPROVAL_CATEGORY, TOOL_DENY_ONLY_CATEGORY } from "./phone-delivery";
import { approvalPushNames } from "./phone-content";

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "u1";
const APPROVAL_ID = "approval-1";
const DEVICE = { language: "en", platform: "ios" as const, token: "ExponentPushToken[abc]" };

const CONFIG = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: "test-model",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: [],
};

const requestMessage = (approvalId: string, toolName: string, input?: unknown) => {
    return {
        content: [
            { input: input ?? { secret: "do not show" }, toolCallId: `call-${approvalId}`, toolName, type: "tool-call" },
            { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
        ],
        role: "assistant",
    };
};

let harness: Harness;
let threadId = "";

const insertMessage = async (order: number, message: unknown, tool = false) =>
    await harness.run(async (ctx: any) => await ctx.db.insert("messages", { message, order, status: "success", stepOrder: 0, threadId, tool, userId: OWNER }));

const names = async (args: { approvalId?: string; userId?: string } = {}) =>
    await harness.run(async (ctx: any) => await approvalPushNames(ctx, { approvalId: args.approvalId ?? APPROVAL_ID, threadId, userId: args.userId ?? OWNER }));

/** A thread with a teammate: a bot named Ada. */
const seedThread = async () => {
    const botId = await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("bots", {
                computerEnabled: false,
                createdAt: 1,
                instructions: "",
                model: "test-model",
                name: "Ada",
                updatedAt: 1,
                userId: OWNER,
            }),
    );

    threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { botId, title: "Inbox", userId: OWNER }))) as string;
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    await seedThread();
    await insertMessage(0, { content: "delete my file", role: "user" });
    await insertMessage(1, requestMessage(APPROVAL_ID, "deleteFile"), true);
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("toolApprovalRuns", {
                approvalId: APPROVAL_ID,
                config: CONFIG,
                createdAt: Date.now(),
                status: "pending",
                threadId,
                userId: OWNER,
            }),
    );
});

afterEach(() => {
    harness.close();
});

describe("the approval alert on a phone", () => {
    const message = (approval: { approvalId: string; hidesText?: boolean; teammate: string; tool: string | null } | undefined) =>
        phoneMessage(DEVICE, {
            notificationId: "n1",
            threadId: "t1",
            urgency: "high",
            ...(approval && { actionable: { ...approval, kind: "approval" as const } }),
        });

    it("names the tool as the title and the teammate as the body", () => {
        const sent = message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: "deleteFile" });

        expect(sent.title).toBe("deleteFile");
        expect(sent.body).toBe("Ada");
        expect(sent.categoryId).toBe(TOOL_APPROVAL_CATEGORY);
    });

    it("carries only ids in data, never the call's arguments, for the names the seeded request loads", async () => {
        // The message is built from what the loader reads off the seeded request, whose arguments hold the secret.
        const loaded = await names();
        const sent = message(loaded ?? undefined);

        expect(sent.title).toBe("deleteFile");
        expect(sent.body).toBe("Ada");

        expect(sent.data).toStrictEqual({ approvalId: APPROVAL_ID, notificationId: "n1", threadId: "t1" });
        expect(JSON.stringify(sent)).not.toContain("do not show");
    });

    it("offers no inline Approve for a forget, whose memories only the chat's card shows", () => {
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: "forget" }).categoryId).toBe(TOOL_DENY_ONLY_CATEGORY);
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: null }).categoryId).toBe(TOOL_APPROVAL_CATEGORY);
    });

    it("offers no inline Approve for a follow-up, whose schedule and prompt only the chat's card shows", () => {
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: "scheduleFollowUp" }).categoryId).toBe(TOOL_DENY_ONLY_CATEGORY);
    });

    it("offers no inline Approve for a new agent, whose instructions only the chat's card shows", () => {
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: "createAgent" }).categoryId).toBe(TOOL_DENY_ONLY_CATEGORY);
    });

    it("offers no inline Approve for a merge, whose head and the stack's list only the chat's card shows", () => {
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: "mergePullRequest" }).categoryId).toBe(TOOL_DENY_ONLY_CATEGORY);
    });

    it("offers Deny alone for a call whose arguments hide text, whose Approve from the phone the server refuses, and Approve for a plain one", async () => {
        const plain = await names();

        expect(plain?.hidesText).toBe(false);
        expect(message(plain ?? undefined).categoryId).toBe(TOOL_APPROVAL_CATEGORY);

        // A newer turn asks about a call whose path holds a soft hyphen: shown and warned on the card, refused from the phone's alert.
        await insertMessage(2, requestMessage("approval-2", "deleteFile", { path: "re\u{AD}port.txt" }), true);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("toolApprovalRuns", {
                    approvalId: "approval-2",
                    config: CONFIG,
                    createdAt: Date.now(),
                    status: "pending",
                    threadId,
                    userId: OWNER,
                }),
        );

        const hidden = await names({ approvalId: "approval-2" });

        expect(hidden).toMatchObject({ approvalId: "approval-2", hidesText: true });
        expect(message(hidden ?? undefined).categoryId).toBe(TOOL_DENY_ONLY_CATEGORY);
    });

    it("leaves a plain notification as it was, with no action set", () => {
        const sent = message(undefined);

        expect(sent.categoryId).toBeUndefined();
        expect(sent.data).toStrictEqual({ notificationId: "n1", threadId: "t1" });
    });

    it("cuts a tool name longer than the lock screen shows", () => {
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: "x".repeat(300) }).title).toHaveLength(100);
    });

    it("titles a call whose name cannot be read back in the phone's own language", () => {
        const german = phoneMessage(
            { ...DEVICE, language: "de-DE" },
            {
                actionable: { approvalId: APPROVAL_ID, kind: "approval", teammate: "Ada", tool: null },
                notificationId: "n1",
                threadId: "t1",
                urgency: "high",
            },
        );

        expect(german.title).toBe("Ein Werkzeug");
        expect(message({ approvalId: APPROVAL_ID, teammate: "Ada", tool: null }).title).toBe("A tool");
    });
});

describe("the names an approval push is built from", () => {
    it("names the tool that is pending and the chat's teammate", async () => {
        expect(await names()).toStrictEqual({ approvalId: APPROVAL_ID, hidesText: false, teammate: "Ada", tool: "deleteFile" });
    });

    it("names another request of the same pause once the one asked is answered, so the push's controls still reach a live request", async () => {
        await harness.run(async (ctx: any) => {
            const [run] = await ctx.db
                .query("toolApprovalRuns")
                .withIndex("by_approvalId", (q: any) => q.eq("approvalId", APPROVAL_ID))
                .take(1);

            await ctx.db.patch("toolApprovalRuns", run._id, { pauseId: APPROVAL_ID, status: "approved" });
            await ctx.db.insert("toolApprovalRuns", {
                approvalId: "a2",
                config: CONFIG,
                createdAt: Date.now(),
                pauseId: APPROVAL_ID,
                status: "pending",
                threadId,
                userId: OWNER,
            });
        });
        await insertMessage(2, requestMessage("a2", "webSearch"), true);

        expect(await names()).toStrictEqual({ approvalId: "a2", hidesText: false, teammate: "Ada", tool: "webSearch" });
    });

    describe("for a pause of several requests", () => {
        // The asked approval belongs to an earlier turn; the newest turn asks a question, a secret and two approvals of the same pause.
        const seedPause = async () => {
            await harness.run(async (ctx: any) => {
                const [run] = await ctx.db
                    .query("toolApprovalRuns")
                    .withIndex("by_approvalId", (q: any) => q.eq("approvalId", APPROVAL_ID))
                    .take(1);

                await ctx.db.patch("toolApprovalRuns", run._id, { pauseId: "pause-1" });
            });

            const asked: [string, string][] = [
                ["a2", "askUser"],
                ["a3", "requestSecret"],
                ["a4", "webSearch"],
                ["a5", "deleteFile"],
            ];

            await insertMessage(
                2,
                {
                    content: asked.flatMap(([approvalId, toolName]) => [
                        { input: {}, toolCallId: `call-${approvalId}`, toolName, type: "tool-call" },
                        { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                    ]),
                    role: "assistant",
                },
                true,
            );

            const now = Date.now();

            await harness.run(async (ctx: any) => {
                for (const [index, [approvalId]] of asked.entries()) {
                    await ctx.db.insert("toolApprovalRuns", {
                        approvalId,
                        config: CONFIG,
                        createdAt: now + index + 1,
                        pauseId: "pause-1",
                        status: "pending",
                        threadId,
                        userId: OWNER,
                    });
                }
            });
        };

        it("names the first ordinary approval the latest turn holds, behind a superseded request, a question and a secret request", async () => {
            await seedPause();

            expect(await names()).toStrictEqual({ approvalId: "a4", hidesText: false, teammate: "Ada", tool: "webSearch" });
        });

        it("reads the thread and the latest turn once however many requests it looks through", async () => {
            await seedPause();

            const { cost, result } = await measureDb(async () => await names());

            expect(result).toMatchObject({ approvalId: "a4" });
            // Reads by id: the thread and the teammate's bot, whatever the number of requests looked at.
            expect({ messages: cost.byTable.messages, reads: cost.byTable["(get probe)"] }).toStrictEqual({ messages: 1, reads: 2 });
        });

        it("reads no messages when no request of the pause is pending", async () => {
            await seedPause();
            await harness.run(async (ctx: any) => {
                const rows = await ctx.db.query("toolApprovalRuns").collect();

                for (const row of rows) {
                    await ctx.db.patch("toolApprovalRuns", row._id, { status: "denied" });
                }
            });

            const { cost, result } = await measureDb(async () => await names());

            expect(result).toBeNull();
            expect(cost.byTable.messages).toBeUndefined();
        });
    });

    it("refuses an approval the conversation has moved past", async () => {
        await insertMessage(2, { content: "never mind", role: "user" });

        expect(await names()).toBeNull();
    });

    it("refuses an approval of another user", async () => {
        expect(await names({ userId: "u2" })).toBeNull();
    });

    it("refuses an approval id that is not on this chat", async () => {
        expect(await names({ approvalId: "approval-missing" })).toBeNull();
    });

    it("refuses a locked chat", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: Date.now() }));

        expect(await names()).toBeNull();
    });

    it("refuses a question, which is answered with text", async () => {
        await insertMessage(2, requestMessage("question-1", "askUser"), true);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("toolApprovalRuns", {
                    approvalId: "question-1",
                    config: CONFIG,
                    createdAt: Date.now(),
                    status: "pending",
                    threadId,
                    userId: OWNER,
                }),
        );

        expect(await names({ approvalId: "question-1" })).toBeNull();
    });

    it("refuses a secret request, which is answered with a value and never with approve or deny", async () => {
        await insertMessage(2, requestMessage("secret-1", "requestSecret"), true);
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("toolApprovalRuns", {
                    approvalId: "secret-1",
                    config: CONFIG,
                    createdAt: Date.now(),
                    secretRequest: true,
                    status: "pending",
                    threadId,
                    userId: OWNER,
                }),
        );

        expect(await names({ approvalId: "secret-1" })).toBeNull();
    });

    it("refuses an approval whose row is no longer pending, though its request still sits in the chat", async () => {
        await harness.run(async (ctx: any) => {
            const [run] = await ctx.db
                .query("toolApprovalRuns")
                .withIndex("by_approvalId", (q: any) => q.eq("approvalId", APPROVAL_ID))
                .take(1);

            await ctx.db.patch("toolApprovalRuns", run._id, { status: "approved" });
        });

        expect(await names()).toBeNull();
    });

    it("refuses an archived chat, as the in-app text path does", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { status: "archived" }));

        expect(await names()).toBeNull();
    });
});

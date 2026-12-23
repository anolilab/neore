/**
 * An approval answered from the phone's push alert: a tool whose details only the chat's card shows (`forget`, `scheduleFollowUp`) is not
 * approved from there, though Deny is, and the card's own answer (no channel) is. The channel is the client's own declaration, so this stops
 * the honest phone app, not the account's owner (`chat/lib/approved-in-the-chat.ts`).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import schema from "../schema";
import { channelRefusal } from "./lib/approved-in-the-chat";
import { respondToToolApproval } from "./tool-permissions";

const OWNER = "user-owner";
const PHONE_REFUSAL = /only the chat can show/iu;

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let threadId: string;

beforeAll(async () => {
    registerModule(registry, "chat_streaming_persistent_library", await import("./streaming/persistent/library"));
}, 60_000);

const as = (userId: string) => harness.withIdentity({ userId } as never);

/** A chat that stopped on one request of `toolName`: the person's message, the call with its request, and the pending approval. */
const pause = async (toolName: string, approvalId: string): Promise<void> => {
    await harness.run(async (context: any) => {
        await context.db.insert("messages", {
            message: { content: "do it", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: false,
            userId: OWNER,
        });
        await context.db.insert("messages", {
            message: {
                content: [
                    { input: {}, toolCallId: `call-${approvalId}`, toolName, type: "tool-call" },
                    { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                ],
                role: "assistant",
            },
            order: 1,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: true,
            userId: OWNER,
        });
        await context.db.insert("toolApprovalRuns", {
            approvalId,
            config: {
                autoMediaEnrichment: false,
                mcpServerNames: [],
                model: "test-model",
                researchDepth: "balanced",
                searchMode: "chat",
                shouldAutoContinue: false,
                toolNames: [toolName],
                toolPermissionKeys: { [toolName]: `builtin:${toolName}` },
            },
            createdAt: Date.now(),
            status: "pending",
            threadId,
            userId: OWNER,
        });
    });
};

const answer = async (approvalId: string, decision: string, channel?: "push-action") =>
    await as(OWNER).mutation(respondToToolApproval as never, { approvalId, decision, threadId, ...(channel && { channel }) } as never);
const pending = async (approvalId: string): Promise<boolean> =>
    await harness.run(async (context: any) => {
        const rows: { approvalId: string; status: string }[] = await context.db.query("toolApprovalRuns").collect();

        return rows.some((row) => row.approvalId === approvalId && row.status === "pending");
    });

beforeEach(async () => {
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (context: any) => await context.db.insert("threads", { status: "active", title: "Inbox", userId: OWNER }));
});

afterEach(() => {
    harness.close();
});

describe("channelRefusal", () => {
    it("refuses an approve of a card-only tool from the push action, and nothing else", () => {
        for (const tool of ["forget", "mergePullRequest", "scheduleFollowUp"]) {
            for (const decision of ["approve", "always", "hour", "today"]) {
                expect(channelRefusal("push-action", decision, tool)).toMatch(PHONE_REFUSAL);
            }

            expect(channelRefusal("push-action", "deny", tool)).toBeUndefined();
            expect(channelRefusal(undefined, "approve", tool)).toBeUndefined();
        }

        expect(channelRefusal("push-action", "approve", "webSearch")).toBeUndefined();
        expect(channelRefusal("push-action", "approve", null)).toBeUndefined();
    });
});

describe("an approval answered from the phone's alert", () => {
    it.each(["scheduleFollowUp", "forget"])("is refused for %s, which stays open for the chat's card", async (tool) => {
        await pause(tool, "approval-1");

        await expect(answer("approval-1", "approve", "push-action")).rejects.toThrow(PHONE_REFUSAL);
        // The refusal rolled the claim back: the request is still pending, and no continuation was queued.
        expect(await pending("approval-1")).toBe(true);
        expect(jobsQueueMessages.filter((message) => message.body.functionPath.includes("continueAfterToolApproval"))).toHaveLength(0);
    });

    it.each(["scheduleFollowUp", "forget"])("accepts a deny of %s", async (tool) => {
        await pause(tool, "approval-1");

        await expect(answer("approval-1", "deny", "push-action")).resolves.toMatchObject({ alreadyResolved: false });
        expect(await pending("approval-1")).toBe(false);
    });

    it("is accepted for a tool that is approved on the phone, as before", async () => {
        await pause("webSearch", "approval-1");

        await expect(answer("approval-1", "approve", "push-action")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("still approves a follow-up from the chat's own card, which names no channel", async () => {
        await pause("scheduleFollowUp", "approval-1");

        await expect(answer("approval-1", "approve")).resolves.toMatchObject({ alreadyResolved: false });
        expect(await pending("approval-1")).toBe(false);
    });
});

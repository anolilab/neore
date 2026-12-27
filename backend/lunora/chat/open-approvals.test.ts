/**
 * `getOpenApprovals`: the open requests of one of the caller's own chats, for the sidebar's "Review" popover. Driven through the real
 * query against the real schema; the session's impersonation mark is the one thing set by the test.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import schema from "../schema";
import { PENDING_APPROVAL_TTL_MS } from "./lib/tool-approval-cleanup";
import { OPEN_APPROVAL_INPUT_MAX } from "./lib/open-approvals";
import { getOpenApprovals } from "./open-approvals";
import { recordPendingToolApprovals } from "./tool-permissions";

const OWNER = "user-owner";
const STRANGER = "user-stranger";

const registry = vi.hoisted(() => new Map<string, unknown>());
/** Set while a test acts as an admin who signed in as the owner. */
const session = vi.hoisted(() => {
    return { impersonatedBy: undefined as string | undefined };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? {
                      activeOrganization: null,
                      email: `${userId}@example.com`,
                      id: userId,
                      impersonatedBy: session.impersonatedBy,
                      isAdmin: false,
                      name: userId,
                      userId,
                  }
                : null;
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

const CONFIG = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: "test-model",
    replyKey: "reply-1",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: [],
};

let harness: Harness;
let threadId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const read = async (userId = OWNER) => await as(userId).query(getOpenApprovals as never, { threadId } as never);

interface Call {
    approvalId: string;
    input?: unknown;
    label?: { server: string; tool: string };
    toolName: string;
}

/** The chat the run stopped in: the person's message, the assistant's calls with their requests, and the requests recorded as a pause does. */
const pause = async (calls: Call[], recorded: Record<string, unknown> = {}): Promise<void> => {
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
                content: calls.flatMap((call) => [
                    {
                        input: call.input ?? {},
                        toolCallId: `call-${call.approvalId}`,
                        toolName: call.toolName,
                        type: "tool-call",
                        ...(call.label && { providerOptions: { neore: { mcpServerName: call.label.server, mcpToolName: call.label.tool } } }),
                    },
                    { approvalId: call.approvalId, toolCallId: `call-${call.approvalId}`, type: "tool-approval-request" },
                ]),
                role: "assistant",
            },
            order: 1,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: true,
            userId: OWNER,
        });
        await context.runMutation(recordPendingToolApprovals, {
            approvalIds: calls.map((call) => call.approvalId),
            config: CONFIG,
            threadId,
            userId: OWNER,
            ...recorded,
        });
    });
};

const patchRun = async (approvalId: string, patch: Record<string, unknown>): Promise<void> => {
    await harness.run(async (context: any) => {
        const runs: { _id: string; approvalId: string }[] = await context.db.query("toolApprovalRuns").collect();

        await context.db.patch("toolApprovalRuns", runs.find((run) => run.approvalId === approvalId)?._id, patch);
    });
};

beforeEach(async () => {
    session.impersonatedBy = undefined;
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (context: any) => await context.db.insert("threads", { status: "active", title: "Inbox", userId: OWNER }));
});

afterEach(() => {
    harness.close();
});

describe("getOpenApprovals", () => {
    it("lists a tool request with its tool, server and arguments as the chat's card shows them", async () => {
        await pause([{ approvalId: "a1", input: { query: "q" }, label: { server: "Notion", tool: "search" }, toolName: "mcp_Notion__search" }]);

        await expect(read()).resolves.toStrictEqual({
            complete: true,
            requests: [
                { answerable: true, approvalId: "a1", hidesText: false, input: JSON.stringify({ query: "q" }, null, 2), server: "Notion", tool: "search" },
            ],
            status: "ok",
        });
    });

    it("says when the arguments hide text, judged on their strings and not on the JSON they are printed as", async () => {
        await pause([
            { approvalId: "a1", input: { command: "ls\r" }, label: { server: "Notion", tool: "search" }, toolName: "mcp_Notion__search" },
            {
                approvalId: "a2",
                input: { content: "\u{FEFF}text", path: "a.txt" },
                label: { server: "Notion", tool: "fs_write" },
                toolName: "mcp_Notion__fs_write",
            },
            { approvalId: "a3", input: { note: "plain" }, label: { server: "Notion", tool: "search" }, toolName: "mcp_Notion__search" },
        ]);

        const listed = (await read()) as { requests: { approvalId: string; hidesText?: boolean; input?: string }[] };

        expect(listed.requests.map(({ approvalId, hidesText }) => [approvalId, hidesText])).toStrictEqual([
            ["a1", true],
            ["a2", true],
            ["a3", false],
        ]);
        // The text shown is the JSON, where the carriage return is only a visible `\r`.
        expect(listed.requests[0]?.input).toContain(String.raw`ls\r`);
    });

    it("answers a chat that is not the caller's as a missing one", async () => {
        await pause([{ approvalId: "a1", toolName: "writeFile" }]);

        await expect(read(STRANGER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("lists nothing for a locked chat", async () => {
        await pause([{ approvalId: "a1", toolName: "writeFile" }]);
        await harness.run(async (context: any) => await context.db.patch("threads", threadId, { lockedAt: Date.now() }));

        await expect(read()).resolves.toStrictEqual({ complete: true, requests: [], status: "locked" });
    });

    it("lists nothing to an admin acting as the owner, who respondToToolApproval would let answer", async () => {
        await pause([{ approvalId: "a1", toolName: "writeFile" }]);
        session.impersonatedBy = "user-admin";

        await expect(read()).resolves.toStrictEqual({ complete: true, requests: [], status: "impersonated" });
    });

    it("answers a person with a write grant on the chat as a missing one: only the owner may answer", async () => {
        await pause([{ approvalId: "a1", toolName: "writeFile" }]);
        await harness.run(async (context: any) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: STRANGER });
        });

        await expect(read(STRANGER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("reads the rows as the chat does for its owner: a placeholder masked for another person shows as the label", async () => {
        await pause([{ approvalId: "a1", input: { to: "\u{27E6}N0a1b2c3d\u{27E7}" }, toolName: "writeFile" }]);
        await harness.run(async (context: any) => {
            const rows: { _id: string; message: { role: string } }[] = await context.db.query("messages").collect();

            const assistant = rows.filter((candidate) => candidate.message.role === "assistant");

            for (const row of assistant) {
                await context.db.patch("messages", row._id, { maskOwner: STRANGER });
            }
        });

        const { requests } = (await read()) as { requests: { input?: string }[] };

        expect(requests[0]?.input).toContain("[sensitive term]");
        expect(requests[0]?.input).not.toContain("N0a1b2c3d");
    });

    it("drops a request that was answered elsewhere", async () => {
        await pause([{ approvalId: "a1", toolName: "writeFile" }]);
        await patchRun("a1", { resolvedAt: Date.now(), resolvedBy: OWNER, status: "approved" });

        await expect(read()).resolves.toMatchObject({ requests: [], status: "ok" });
    });

    it("drops a request past its answer window", async () => {
        await pause([{ approvalId: "a1", toolName: "writeFile" }]);
        await patchRun("a1", { createdAt: Date.now() - PENDING_APPROVAL_TTL_MS - 1000 });

        await expect(read()).resolves.toMatchObject({ requests: [], status: "ok" });
    });

    it("says only that a question, a sign-in and arguments too long to show whole are not answerable here", async () => {
        await pause(
            [
                { approvalId: "q1", input: { question: "Which one?" }, toolName: "askUser" },
                { approvalId: "s1", input: {}, label: { server: "Notion", tool: "search" }, toolName: "mcp_Notion__search" },
                { approvalId: "l1", input: { text: "x".repeat(OPEN_APPROVAL_INPUT_MAX + 1) }, toolName: "writeFile" },
                { approvalId: "f1", input: { memories: [{ id: "m", text: "secret" }] }, toolName: "forget" },
            ],
            { connectorSignIns: [{ approvalId: "s1", slug: "notion" }] },
        );

        const { requests } = (await read()) as { requests: Record<string, unknown>[] };

        expect(requests).toStrictEqual([
            { answerable: false, approvalId: "q1" },
            { answerable: false, approvalId: "s1" },
            { answerable: false, approvalId: "l1" },
            { answerable: false, approvalId: "f1" },
        ]);
    });
});

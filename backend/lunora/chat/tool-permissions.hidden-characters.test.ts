/**
 * A remembered answer ("always", an hour, today) is refused for a call whose arguments hold a hidden character: the card spells it out
 * and offers none, so only a client that skips the card sends one. The refusal rolls the claim back, so the request stays open.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import schema from "../schema";
import { deviceRuntimeToolName } from "./lib/device-tools";
import { inputHidesText } from "./lib/input-hides-text";
import { respondToToolApproval } from "./tool-permissions";

const OWNER = "user-owner";
const HIDDEN_REFUSAL = /hidden characters/iu;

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

/** A chat that stopped on one request of `toolName` with `input`, and the pending approval. */
const pause = async (toolName: string, input: unknown, approvalId: string): Promise<void> => {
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
                    { input, toolCallId: `call-${approvalId}`, toolName, type: "tool-call" },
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
    await as(OWNER).mutation(respondToToolApproval as never, { approvalId, channel, decision, threadId } as never);

const pending = async (approvalId: string): Promise<boolean> =>
    await harness.run(async (context: any) => {
        const rows: { approvalId: string; status: string }[] = await context.db.query("toolApprovalRuns").collect();

        return rows.some((row) => row.approvalId === approvalId && row.status === "pending");
    });

const storedPermission = async (): Promise<unknown> =>
    await harness.run(async (context: any) => {
        const rows: { toolPermissionGrants?: unknown; toolPermissions?: unknown }[] = await context.db.query("aiUserPreferences").collect();

        return rows.map((row) => [row.toolPermissions, row.toolPermissionGrants]);
    });

beforeEach(async () => {
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (context: any) => await context.db.insert("threads", { status: "active", title: "Inbox", userId: OWNER }));
});

afterEach(() => {
    harness.close();
});

describe("inputHidesText", () => {
    it("flags a direction override and nothing a person writes", () => {
        expect(inputHidesText({ path: "b\u{202E}.txt" })).toBe(true);
        expect(inputHidesText({ note: "Grüße 👨\u{200D}👩, مرحبا" })).toBe(false);
        expect(inputHidesText(undefined)).toBe(false);
    });

    it("judges the strings of the arguments, where a carriage return or an escape character is not yet written as `\\r`", () => {
        expect(inputHidesText({ command: "ls\r" })).toBe(true);
        expect(inputHidesText({ nested: { list: ["a\u{1B}b"] } })).toBe(true);
        expect(inputHidesText({ "key\u{202E}": "value" })).toBe(true);
        expect(inputHidesText({ note: "line\r\nline" })).toBe(false);
    });

    it("lets a file write's content start with a byte order mark, and no other string", () => {
        expect(inputHidesText({ content: "\u{FEFF}hello", path: "a.txt" }, "fs_write")).toBe(false);
        expect(inputHidesText({ content: "a\u{FEFF}b", path: "a.txt" }, "fs_write")).toBe(true);
        expect(inputHidesText({ path: "\u{FEFF}a.txt" }, "fs_write")).toBe(true);
    });

    it("knows a device's file write by the name the run gave it", () => {
        const name = deviceRuntimeToolName("device-id-123456", "fs_write");

        expect(name.endsWith("__fs_write")).toBe(true);
        expect(inputHidesText({ content: "\u{FEFF}hello", path: "a.txt" }, name)).toBe(false);
        expect(inputHidesText({ content: "a\u{FEFF}b", path: "a.txt" }, name)).toBe(true);
    });

    it("takes the `content` of any other tool as words, not a file", () => {
        expect(inputHidesText({ content: "\u{FEFF}hello" })).toBe(true);
        expect(inputHidesText({ content: "\u{FEFF}hello" }, "searchNotes")).toBe(true);
    });

    it("lets a Persian suffix pass in the words of a call, and not a zero-width space between Latin letters", () => {
        expect(inputHidesText({ text: "PDF\u{200C}\u{647}\u{627}" })).toBe(false);
        expect(inputHidesText({ text: "a\u{200B}b" })).toBe(true);
    });
});

describe("a remembered answer for a call with a hidden character", () => {
    it.each(["always", "hour", "today"])("is refused for %s and leaves the request open", async (decision) => {
        await pause("webSearch", { query: "a\u{200B}b" }, "approval-1");

        await expect(answer("approval-1", decision)).rejects.toThrow(HIDDEN_REFUSAL);
        expect(await pending("approval-1")).toBe(true);
        expect(await storedPermission()).toEqual([]);
        expect(jobsQueueMessages.filter((message) => message.body.functionPath.includes("continueAfterToolApproval"))).toHaveLength(0);
    });

    it("lets the same call be approved once", async () => {
        await pause("webSearch", { query: "a\u{200B}b" }, "approval-1");

        await expect(answer("approval-1", "approve")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("refuses an approve from the phone's alert, which cannot spell the character out, and leaves the request open", async () => {
        await pause("webSearch", { query: "a\u{200B}b" }, "approval-1");

        await expect(answer("approval-1", "approve", "push-action")).rejects.toThrow(HIDDEN_REFUSAL);
        expect(await pending("approval-1")).toBe(true);
        expect(jobsQueueMessages.filter((message) => message.body.functionPath.includes("continueAfterToolApproval"))).toHaveLength(0);
    });

    it.each([
        ["a soft hyphen", "Be\u{AD}richt"],
        ["a lone carriage return", "one\rtwo"],
    ])("holds a call with %s to the same rule, though a call that would run unasked is not stopped for it", async (_name, query) => {
        await pause("webSearch", { query }, "approval-1");

        await expect(answer("approval-1", "always")).rejects.toThrow(HIDDEN_REFUSAL);
        await expect(answer("approval-1", "approve", "push-action")).rejects.toThrow(HIDDEN_REFUSAL);
        expect(await pending("approval-1")).toBe(true);
        expect(await storedPermission()).toEqual([]);
    });

    it("lets the phone's alert approve a plain call", async () => {
        await pause("webSearch", { query: "plain text" }, "approval-1");

        await expect(answer("approval-1", "approve", "push-action")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("lets the phone's alert deny a call with a hidden character", async () => {
        await pause("webSearch", { query: "a\u{202E}b" }, "approval-1");

        await expect(answer("approval-1", "deny", "push-action")).resolves.toMatchObject({ alreadyResolved: false });
        expect(await pending("approval-1")).toBe(false);
    });

    it("lets the same call be denied", async () => {
        await pause("webSearch", { query: "a\u{202E}b" }, "approval-1");

        await expect(answer("approval-1", "deny")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("still stores an always for a plain call", async () => {
        await pause("webSearch", { query: "plain text" }, "approval-1");

        await expect(answer("approval-1", "always")).resolves.toMatchObject({ alreadyResolved: false });
        expect(await pending("approval-1")).toBe(false);
        expect(await storedPermission()).toHaveLength(1);
    });
});

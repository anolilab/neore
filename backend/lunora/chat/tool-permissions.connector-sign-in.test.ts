/**
 * A run paused on a connector's sign-in (`connectorSignIn` on the approval row): it is approved only once that connector is signed in,
 * only as a single approval (never a standing allow), answered once, denied freely, closed when its reply is abandoned, and a locked
 * chat's owner needs the unlock proof. Driven through the real `respondToToolApproval` against the real schema.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { THREAD_LOCKED_CODE } from "../lib/thread-lock";
import schema from "../schema";
import { getConnectorSignInRequest } from "./connector-sign-in-request";
import { CONNECTOR_SIGN_IN_DECLINED, CONNECTOR_STILL_SIGNED_OUT } from "./lib/connector-sign-in-pause";
import { discardPausedThreadSecrets } from "./lib/secret-requests";
import { recordPendingToolApprovals, respondToToolApproval } from "./tool-permissions";

const OWNER = "user-owner";
const APPROVAL = "approval-1";
const ANSWERED_ONCE = /answered once/iu;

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

const CONFIG = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: "test-model",
    replyKey: "reply-1",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: ["mcp_Notion__search"],
};

const oauthClient = {
    clientId: "dyn",
    clientSource: "dcr" as const,
    issuer: "https://mcp.example.com",
    resource: "https://mcp.example.com/mcp",
    tokenEndpoint: "https://mcp.example.com/token",
    tokenEndpointAuthMethod: "none" as const,
};

let harness: Harness;
let threadId: string;
let connectorId: string;

beforeAll(async () => {
    registerModule(registry, "chat_streaming_persistent_library", await import("./streaming/persistent/library"));
}, 60_000);

const as = (userId: string) => harness.withIdentity({ userId } as never);

/** The chat the run stopped in: the person's message, the call with its request, and the request recorded as a pause does. */
const pause = async (signIn: boolean | "server" = true): Promise<void> => {
    await harness.run(async (context: any) => {
        await context.db.insert("messages", {
            message: { content: "search", role: "user" },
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
                    { input: {}, toolCallId: "call-1", toolName: "mcp_Notion__search", type: "tool-call" },
                    { approvalId: APPROVAL, toolCallId: "call-1", type: "tool-approval-request" },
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
        await context.runMutation(recordPendingToolApprovals, {
            approvalIds: [APPROVAL],
            config: CONFIG,
            ...(signIn === true && { connectorSignIns: [{ approvalId: APPROVAL, slug: "notion" }] }),
            ...(signIn === "server" && { serverSignIns: [{ approvalId: APPROVAL, name: "Our wiki" }] }),
            threadId,
            userId: OWNER,
        });
    });
};

const setStatus = async (status: "connected" | "disconnected" | "error" | "expired", tokenExpiresAt?: number): Promise<void> => {
    await harness.run(async (context: any) => {
        await context.db.patch("userConnectors", connectorId, { status, ...(tokenExpiresAt !== undefined && { tokenExpiresAt }) });
    });
};

const answer = async (decision: string, extra: Record<string, unknown> = {}) =>
    await as(OWNER).mutation(respondToToolApproval as never, { approvalId: APPROVAL, decision, threadId, ...extra } as never);

interface ApprovalRow {
    approvalId: string;
    connectorSignIn?: { slug: string; source: string };
    resolvedBy?: string;
    status: string;
}

const row = async (): Promise<ApprovalRow> =>
    await harness.run(async (context: any) => {
        const runs: ApprovalRow[] = await context.db.query("toolApprovalRuns").collect();

        return runs.find((run) => run.approvalId === APPROVAL) as ApprovalRow;
    });

const statusOf = async (): Promise<string> => {
    const { status } = await row();

    return status;
};

const continuations = () => jobsQueueMessages.filter((message) => message.body.functionPath.includes("continueAfterToolApproval"));

beforeEach(async () => {
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (context: any) => await context.db.insert("threads", { status: "active", title: "Inbox", userId: OWNER }));
    connectorId = await harness.run(async (context: any) => {
        const definitionId = await context.db.insert("connectorDefinitions", {
            capabilities: [],
            category: "dev",
            description: "d",
            isBuiltIn: true,
            isPremium: false,
            mcpProtocol: "http",
            mcpWorkerUrl: "https://mcp.example.com/notion",
            name: "Notion",
            oauthProvider: "notion",
            oauthScopes: [],
            requiresOAuth: true,
            slug: "notion",
            status: "active",
            toolCategories: [],
        });

        return await context.db.insert("userConnectors", {
            connectedAt: 1,
            connectorDefinitionId: definitionId,
            oauthClient,
            scopes: [],
            status: "expired",
            userId: OWNER,
        });
    });
});

afterEach(() => {
    harness.close();
});

describe("a pause recorded as a connector sign-in", () => {
    it("keeps the connector's slug on the row and nothing else about the server", async () => {
        await pause();

        const { connectorSignIn } = await row();

        expect(connectorSignIn).toStrictEqual({ slug: "notion", source: "connector" });
    });

    it("leaves a plain request without the mark", async () => {
        await pause(false);

        const { connectorSignIn } = await row();

        expect(connectorSignIn).toBeUndefined();
    });
});

describe("answering a connector sign-in request", () => {
    it("refuses an approval while the connector is still signed out, and the request stays open", async () => {
        await pause();

        await expect(answer("approve")).rejects.toMatchObject({ data: { code: CONNECTOR_STILL_SIGNED_OUT } });
        expect(await statusOf()).toBe("pending");
        expect(continuations()).toHaveLength(0);
    });

    it("refuses an approval while the failed attempt behind it has a token past its end, or the connector was disconnected", async () => {
        await pause();
        await setStatus("error", Date.now() - 60_000);

        await expect(answer("approve")).rejects.toMatchObject({ data: { code: CONNECTOR_STILL_SIGNED_OUT } });

        await setStatus("disconnected");

        await expect(answer("approve")).rejects.toMatchObject({ data: { code: CONNECTOR_STILL_SIGNED_OUT } });
        expect(await statusOf()).toBe("pending");
    });

    it("approves a connector whose last attempt failed but whose token still lives: the pause itself would not have stopped on it", async () => {
        await pause();
        await setStatus("error", Date.now() + 3_600_000);

        await expect(answer("approve")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("approves once the connector is signed in, and queues the continuation once", async () => {
        await pause();
        await setStatus("connected");

        await expect(answer("approve")).resolves.toMatchObject({ alreadyResolved: false });
        expect(await statusOf()).toBe("approved");
        expect(continuations()).toHaveLength(1);
    });

    it.each(["always", "hour", "today"])("never takes %s: a sign-in is not a standing allow, even for a connector that is signed in", async (decision) => {
        await pause();
        await setStatus("connected");

        await expect(answer(decision)).rejects.toThrow(ANSWERED_ONCE);
        expect(await statusOf()).toBe("pending");
        expect(continuations()).toHaveLength(0);
    });

    it("refuses a second answer: the first one holds", async () => {
        await pause();
        await setStatus("connected");
        await answer("approve");

        await expect(answer("approve")).resolves.toMatchObject({ alreadyResolved: true });
        expect(continuations()).toHaveLength(1);
    });

    it("denies without the sign-in, and tells the run the fixed reason", async () => {
        await pause();

        await expect(answer("deny")).resolves.toMatchObject({ alreadyResolved: false });
        expect(await statusOf()).toBe("denied");

        const [queued] = continuations();

        expect(queued?.body.args).toMatchObject({ approved: false, denyReason: CONNECTOR_SIGN_IN_DECLINED });
    });

    it("does not touch a plain approval: it resumes whatever the connector's state is", async () => {
        await pause(false);

        await expect(answer("approve")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("needs the owner's unlock proof on a locked chat", async () => {
        await pause();
        await setStatus("connected");
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { lockedAt: Date.now() });
        });

        await expect(answer("approve")).rejects.toMatchObject({ data: { code: THREAD_LOCKED_CODE } });
        expect(await statusOf()).toBe("pending");
        expect(continuations()).toHaveLength(0);
    });
});

describe("the card's read of a connector sign-in request", () => {
    const read = async (userId = OWNER, args: Record<string, unknown> = {}) =>
        await as(userId).query(getConnectorSignInRequest as never, { approvalId: APPROVAL, threadId, ...args } as never);

    it("names the connector and says it is signed out while the grant needs the person", async () => {
        await pause();

        await expect(read()).resolves.toStrictEqual({ name: "Notion", signedIn: false, slug: "notion", source: "connector", state: "open" });
    });

    it("turns to signed in once the grant is usable again: the state the answer accepts", async () => {
        await pause();
        await setStatus("connected");

        await expect(read()).resolves.toStrictEqual({ name: "Notion", signedIn: true, slug: "notion", source: "connector", state: "open" });
        await expect(answer("approve")).resolves.toMatchObject({ alreadyResolved: false });
    });

    it("answers nothing for a plain approval, another person, another chat or an unknown id", async () => {
        await pause(false);

        await expect(read()).resolves.toBeNull();

        await harness.run(async (context: any) => {
            const [pending] = await context.db.query("toolApprovalRuns").collect();

            await context.db.patch("toolApprovalRuns", pending._id, { connectorSignIn: { slug: "notion", source: "connector" } });
        });

        await expect(read()).resolves.toStrictEqual({ name: "Notion", signedIn: false, slug: "notion", source: "connector", state: "open" });
        await expect(read("user-other")).resolves.toBeNull();
        await expect(read(OWNER, { approvalId: "nope" })).resolves.toBeNull();
    });

    it("keeps answering after the request is answered, so the card says what happened instead of turning plain", async () => {
        await pause();
        await setStatus("connected");
        await answer("approve");

        await expect(read()).resolves.toMatchObject({ state: "continued" });
    });

    it("says a denied request was declined, and an abandoned one closed", async () => {
        await pause();
        await answer("deny");

        await expect(read()).resolves.toMatchObject({ state: "declined" });

        await harness.run(async (context: any) => {
            const [closing] = await context.db.query("toolApprovalRuns").collect();

            await context.db.patch("toolApprovalRuns", closing._id, { resolvedBy: "abandoned" });
        });

        await expect(read()).resolves.toMatchObject({ state: "closed" });
    });
});

describe("an abandoned connector sign-in request", () => {
    it("is closed with its reply, and a late answer is refused", async () => {
        await pause();
        await setStatus("connected");

        await harness.run(async (context: any) => await discardPausedThreadSecrets(context, { threadId: threadId as never }));

        const closed = await row();

        expect(closed).toMatchObject({ resolvedBy: "abandoned", status: "denied" });
        await expect(answer("approve")).rejects.toMatchObject({ data: { code: "TOOL_REQUEST_ABANDONED" } });
        expect(continuations()).toHaveLength(0);
    });
});

describe("a call that waits for one of the person's own servers", () => {
    const URL = "https://notes.example.com/mcp";
    const read = async (userId = OWNER) => await as(userId).query(getConnectorSignInRequest as never, { approvalId: APPROVAL, threadId } as never);
    let grantId: string;

    const setGrant = async (status: string): Promise<void> => {
        await harness.run(async (context: any) => await context.db.patch("mcpServerGrants", grantId, { status }));
    };

    beforeEach(async () => {
        grantId = await harness.run(async (context: any) => {
            await context.db.insert("aiUserPreferences", { mcpServers: [{ enabled: true, name: "Our wiki", protocol: "http", url: URL }], userId: OWNER });

            return await context.db.insert("mcpServerGrants", {
                connectedAt: 1,
                encryptedTokens: "v1:x",
                hasRefreshToken: false,
                oauthClient,
                scopes: [],
                serverName: "Our wiki",
                serverUrl: URL,
                status: "expired",
                userId: OWNER,
            });
        });
        await pause("server");
    });

    it("keeps the server's name on the row and nothing else of it, and shows it on the card to its owner alone", async () => {
        const recorded = (await row()) as unknown as Record<string, unknown>;

        expect(recorded.serverSignIn).toStrictEqual({ name: "Our wiki" });
        expect(recorded).not.toHaveProperty("connectorSignIn");
        expect(JSON.stringify(recorded)).not.toContain(URL);
        await expect(read()).resolves.toStrictEqual({ name: "Our wiki", signedIn: false, slug: "Our wiki", source: "server", state: "open" });
        await expect(read("user-other")).resolves.toBeNull();
    });

    it("is approved only once that server is signed in, never as a standing allow", async () => {
        await expect(answer("approve")).rejects.toMatchObject({ data: { code: CONNECTOR_STILL_SIGNED_OUT } });
        await expect(answer("always")).rejects.toThrow(ANSWERED_ONCE);
        await expect(statusOf()).resolves.toBe("pending");

        await setGrant("connected");
        await expect(answer("approve")).resolves.toMatchObject({ alreadyResolved: false });
        expect(continuations()).toHaveLength(1);
        await expect(read()).resolves.toMatchObject({ signedIn: true, state: "continued" });
    });

    it("is refused when the server was removed meanwhile, and can still be gone on without", async () => {
        await setGrant("connected");
        await harness.run(async (context: any) => {
            const [preferences] = await context.db.query("aiUserPreferences").collect();

            await context.db.patch("aiUserPreferences", preferences._id, { mcpServers: [] });
        });

        await expect(answer("approve")).rejects.toMatchObject({ data: { code: CONNECTOR_STILL_SIGNED_OUT } });
        await expect(answer("deny")).resolves.toMatchObject({ alreadyResolved: false });

        const [continuation] = continuations();

        expect(JSON.stringify(continuation?.body)).toContain(CONNECTOR_SIGN_IN_DECLINED);
    });

    it("is closed with its reply when that is abandoned", async () => {
        await setGrant("connected");
        await harness.run(async (context: any) => await discardPausedThreadSecrets(context, { threadId: threadId as never }));
        await expect(answer("approve")).rejects.toMatchObject({ data: { code: "TOOL_REQUEST_ABANDONED" } });
    });
});

/**
 * The servers an owner turned off for a chat are the OWNER's setting: the real read procedures carry the list to the owner (the web
 * reads it from `getThread`, whose output validator must declare it) and to nobody else, and a thread list that holds such a row
 * still validates.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../schema");
const agentThreads = await import("../agent/threads");
const chatFunctions = await import("./functions");
const { getThreadWithData } = await import("./composite");
const { readPublicThread } = await import("./sharing");
const { getThreadListDataBatchHandler } = await import("../agent/threads");

const OWNER = "owner";
const GRANTEE = "grantee";
const STRANGER = "stranger";
const TOKEN = "public-token-2";
const ENTRY = "server:Docs";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);

    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", {
            disabledConnectors: [ENTRY, "connector:gmail"],
            isPublic: true,
            model: "m",
            publicAccessToken: TOKEN,
            status: "active",
            title: "Shared chat",
            userId: OWNER,
        });
        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: GRANTEE });
    }) as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string | undefined) => (userId === undefined ? harness : harness.withIdentity({ userId } as never));
const seen = (value: unknown) => JSON.stringify(value ?? null);

const readers: [string, (viewer: string | undefined) => Promise<unknown>][] = [
    ["agent threads.getThread", async (viewer) => await as(viewer).query(agentThreads.getThread as never, { threadId } as never)],
    ["chat functions.getThread", async (viewer) => await as(viewer).query(chatFunctions.getThread as never, { threadId } as never)],
    ["composite getThreadWithData", async (viewer) => await as(viewer).query(getThreadWithData as never, { threadId } as never)],
];

describe("the servers turned off for a chat are its owner's alone", () => {
    it("reach the owner through the reads the web uses", async () => {
        const read = (await as(OWNER).query(chatFunctions.getThread as never, { threadId } as never)) as { disabledConnectors?: string[] };

        expect(read.disabledConnectors).toStrictEqual([ENTRY, "connector:gmail"]);
        expect(seen(await as(OWNER).query(agentThreads.getThread as never, { threadId } as never))).toContain(ENTRY);
    });

    it("keep a thread list that holds such a row valid", async () => {
        const page = await harness.run((async (ctx: any) => await getThreadListDataBatchHandler(ctx, { userId: OWNER })) as never);

        expect(seen(page)).toContain(threadId);
    });

    describe.each(readers)("%s", (name, read) => {
        it.each([
            ["a grantee", GRANTEE],
            ["a signed-in stranger", STRANGER],
            ["an anonymous visitor", undefined],
        ])("does not carry them to %s", async (_who, viewer) => {
            // A read that needs a session refuses a visitor outright, which carries nothing either.
            if (viewer === undefined && name === "composite getThreadWithData") {
                await expect(read(viewer)).rejects.toThrow("Please sign in to continue");

                return;
            }

            const result = await read(viewer);

            expect(seen(result)).not.toContain(ENTRY);
            expect(seen(result)).not.toContain("disabledConnectors");
        });
    });

    it("are not on the public share page", async () => {
        const page = await harness.run((async (ctx: any) => await ctx.runQuery(readPublicThread, { publicAccessToken: TOKEN })) as never);

        expect(seen(page)).not.toContain(ENTRY);
        expect(seen(page)).not.toContain("disabledConnectors");
    });
});

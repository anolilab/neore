/**
 * A person's masked terms and the readers on the light sign-in (`getThreadUIMessages`, `getThreadWithData`, the prompt outline),
 * with the REAL sign-in helpers: the light user carries no session, so an admin acting as the person is told apart by the session
 * row (`viewRowsForCaller`). Nothing of `lib/crpc-auth-helpers` or `auth` is mocked here.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { measureDb, warmGlobalDb } = await import("../../test/db-cost");
const { default: schema } = await import("../schema");
const { encryptKey } = await import("../lib/encryption");
const { getThreadUIMessages, getToolOutput } = await import("./functions");
const { getThreadPromptOutline } = await import("./prompt-outline");
const { getThreadWithData } = await import("./composite");

const FAR = Date.UTC(9000, 0);
const LABEL = "[sensitive term]";
const OWNER_PLACEHOLDER = "⟦N0a1b2c3d⟧";
const COLLABORATOR_PLACEHOLDER = "⟦N4e5f6a7b⟧";

let harness: ReturnType<typeof lunoraTest>;
let owner: string;
let collaborator: string;
let threadId: string;
let ownSession: string;
let impersonatedSession: string;
let expiredSession: string;
let collaboratorSession: string;
let collaboratorImpersonatedSession: string;

type Seeded = Record<
    "collaborator" | "collaboratorImpersonatedSession" | "collaboratorSession" | "expiredSession" | "impersonatedSession" | "owner" | "ownSession" | "thread",
    string
>;

const terms = async (id: string, term: string) => await encryptKey(JSON.stringify([{ id, term }]), "sensitive-terms");

beforeEach(async () => {
    harness = lunoraTest(schema as never);

    const ids = (await harness.run((async (ctx: any) => {
        const user = async (name: string) =>
            await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 });
        const session = async (userId: string, fields: Record<string, unknown> = {}) =>
            await ctx.db.insert("session", { createdAt: 1, expiresAt: FAR, token: `token-${Math.random()}`, updatedAt: 1, userId, ...fields });
        const prompt = async (thread: string, order: number, userId: string, text: string) =>
            await ctx.db.insert("messages", {
                maskOwner: userId,
                message: { content: text, role: "user" },
                order,
                status: "success",
                stepOrder: 0,
                text,
                threadId: thread,
                tool: false,
                userId,
            });

        const ownerId = (await user("owner")) as string;
        const collaboratorId = (await user("collaborator")) as string;
        const thread = (await ctx.db.insert("threads", { model: "m", status: "active", title: "t", userId: ownerId })) as string;

        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: ownerId, ownerId, permission: "write", threadId: thread, userId: collaboratorId });
        await ctx.db.insert("aiUserPreferences", { sensitiveTermsEncrypted: await terms("0a1b2c3d", "Anna Müller"), userId: ownerId });
        await ctx.db.insert("aiUserPreferences", { sensitiveTermsEncrypted: await terms("4e5f6a7b", "Berit Vogel"), userId: collaboratorId });
        await prompt(thread, 0, ownerId, `Write to ${OWNER_PLACEHOLDER}`);
        await prompt(thread, 1, collaboratorId, `Hello ${COLLABORATOR_PLACEHOLDER}`);

        return {
            collaborator: collaboratorId,
            collaboratorImpersonatedSession: await session(collaboratorId, { impersonatedBy: "admin-1" }),
            collaboratorSession: await session(collaboratorId),
            expiredSession: await session(ownerId, { expiresAt: 1 }),
            impersonatedSession: await session(ownerId, { impersonatedBy: "admin-1" }),
            owner: ownerId,
            ownSession: await session(ownerId),
            thread,
        };
    }) as never)) as Seeded;

    ({ collaborator, collaboratorImpersonatedSession, collaboratorSession, expiredSession, impersonatedSession, owner, ownSession } = ids);
    threadId = ids.thread;
});

afterEach(() => {
    harness.close();
});

type Caller = { grantSessionId?: string; sessionId?: string; userId: string };

const as = (caller: Caller) => harness.withIdentity(caller as never);

const uiPage = async (caller: Caller) =>
    JSON.stringify(((await as(caller).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 20 }, threadId } as never)) as any).page);

const withDataPage = async (caller: Caller) =>
    JSON.stringify(((await as(caller).query(getThreadWithData as never, { threadId } as never)) as any).messages.page);

const outline = async (caller: Caller) => JSON.stringify(((await as(caller).query(getThreadPromptOutline as never, { threadId } as never)) as any).items);

const reads = [
    ["getThreadUIMessages", uiPage],
    ["getThreadWithData", withDataPage],
    ["the prompt outline", outline],
] as const;

describe.each(reads)("%s", (_name, read) => {
    it("shows a person's own session their terms, and the label for a collaborator's row", async () => {
        const seen = await read({ sessionId: ownSession, userId: owner });

        expect(seen).toContain("Anna Müller");
        expect(seen).not.toContain("Berit");
        expect(seen).not.toContain(COLLABORATOR_PLACEHOLDER);
        expect(seen).toContain(LABEL);
    });

    it("shows a session an admin opened as the person only the label", async () => {
        const seen = await read({ sessionId: impersonatedSession, userId: owner });

        expect(seen).not.toContain("Anna");
        expect(seen).not.toContain("Berit");
        expect(seen).not.toContain("⟦N");
        expect(seen).toContain(LABEL);
    });

    it("keeps the terms masked when the session cannot be read as the person's: expired, missing, or another user's", async () => {
        for (const sessionId of [expiredSession, "session-that-is-gone", collaboratorSession]) {
            const seen = await read({ sessionId, userId: owner });

            expect(seen).not.toContain("Anna");
            expect(seen).not.toContain("⟦N0a1b2c3d");
            expect(seen).toContain(LABEL);
        }
    });

    it("treats an app's grant, and a sign-in that names no session, as the person's own, as authQuery does", async () => {
        for (const caller of [{ grantSessionId: ownSession, userId: owner }, { userId: owner }]) {
            expect(await read(caller)).toContain("Anna Müller");
        }
    });

    it("gives a collaborator their own terms and the owner's row as the label, and only the label while an admin acts as them", async () => {
        const own = await read({ sessionId: collaboratorSession, userId: collaborator });

        expect(own).toContain("Berit Vogel");
        expect(own).not.toContain("Anna");
        expect(own).not.toContain(OWNER_PLACEHOLDER);

        const impersonated = await read({ sessionId: collaboratorImpersonatedSession, userId: collaborator });

        expect(impersonated).not.toContain("Berit");
        expect(impersonated).not.toContain("Anna");
        expect(impersonated).not.toContain("⟦N");
        expect(impersonated).toContain(LABEL);
    });
});

describe("a call only the owner may read", () => {
    const withCall = async () =>
        (await harness.run((async (ctx: any) => {
            const thread = await ctx.db.insert("threads", { model: "m", status: "active", title: "plain", userId: owner });
            const message = await ctx.db.insert("messages", {
                message: {
                    content: [
                        {
                            output: {
                                type: "json",
                                value: { chats: [{ id: "c1", lastActivityAt: 1, title: "Salary talks" }], collections: [], truncated: false },
                            },
                            toolCallId: "call-1",
                            toolName: "listChats",
                            type: "tool-result",
                        },
                    ],
                    role: "tool",
                },
                order: 0,
                status: "success",
                stepOrder: 0,
                threadId: thread,
                tool: true,
                userId: owner,
            });

            await ctx.db.insert("threadAccess", {
                grantedAt: 0,
                grantedBy: owner,
                ownerId: owner,
                permission: "write",
                threadId: thread,
                userId: collaborator,
            });

            return { message, thread };
        }) as never)) as { message: string; thread: string };

    const page = async (caller: Caller, thread: string) =>
        JSON.stringify(
            ((await as(caller).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 20 }, threadId: thread } as never)) as any).page,
        );

    const output = async (caller: Caller, { message, thread }: { message: string; thread: string }) =>
        JSON.stringify(await as(caller).query(getToolOutput as never, { messageId: message, threadId: thread, toolCallId: "call-1" } as never));

    it("is shown to the owner's own session and cut for one an admin opened as them, in the page and in its full output", async () => {
        const seeded = await withCall();

        expect(await page({ sessionId: ownSession, userId: owner }, seeded.thread)).toContain("Salary talks");
        expect(await page({ sessionId: impersonatedSession, userId: owner }, seeded.thread)).not.toContain("Salary talks");
        expect(await output({ sessionId: ownSession, userId: owner }, seeded)).toContain("Salary talks");
        expect(await output({ sessionId: impersonatedSession, userId: owner }, seeded)).not.toContain("Salary talks");
    });

    it("reads no session for a collaborator, who is never sent it", async () => {
        const seeded = await withCall();

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await page({ sessionId: collaboratorSession, userId: collaborator }, seeded.thread));

        expect(result).not.toContain("Salary talks");
        expect(cost.byTable.session ?? 0, JSON.stringify(cost.byTable)).toBe(0);
    });
});

describe("what the session read costs", () => {
    const plainThread = async () =>
        (await harness.run((async (ctx: any) => {
            const thread = await ctx.db.insert("threads", { model: "m", status: "active", title: "plain", userId: owner });

            await ctx.db.insert("messages", {
                message: { content: "no terms", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "no terms",
                threadId: thread,
                tool: false,
                userId: owner,
            });

            return thread;
        }) as never)) as string;

    it("reads no session for a page with no masked row of the viewer's, and one for a page with one", async () => {
        const plain = await plainThread();

        await warmGlobalDb(harness);

        const caller = { sessionId: ownSession, userId: owner };
        const queries = [
            [
                getThreadUIMessages,
                (id: string) => {
                    return { paginationOpts: { cursor: null, numItems: 20 }, threadId: id };
                },
            ],
            [
                getThreadWithData,
                (id: string) => {
                    return { threadId: id };
                },
            ],
            [
                getThreadPromptOutline,
                (id: string) => {
                    return { threadId: id };
                },
            ],
        ] as const;

        for (const [procedure, args] of queries) {
            const without = await measureDb(async () => await as(caller).query(procedure as never, args(plain) as never));
            const masked = await measureDb(async () => await as(caller).query(procedure as never, args(threadId) as never));

            expect(without.cost.byTable.session ?? 0, JSON.stringify(without.cost.byTable)).toBe(0);
            expect(masked.cost.byTable.session, JSON.stringify(masked.cost.byTable)).toBe(1);
        }
    });

    it("reads the session once for an outline of two pages that each hold a masked row", async () => {
        await harness.run((async (ctx: any) => {
            for (let order = 2; order < 150; order += 1) {
                await ctx.db.insert("messages", {
                    ...(order === 149 && { maskOwner: owner }),
                    message: { content: `prompt ${order}`, role: "user" },
                    order,
                    status: "success",
                    stepOrder: 0,
                    text: order === 149 ? `Write to ${OWNER_PLACEHOLDER}` : `prompt ${order}`,
                    threadId,
                    tool: false,
                    userId: owner,
                });
            }
        }) as never);
        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(
            async () => (await as({ sessionId: ownSession, userId: owner }).query(getThreadPromptOutline as never, { threadId } as never)) as any,
        );

        expect(JSON.stringify(result.items)).toContain("Anna Müller");
        expect(cost.byTable.session, JSON.stringify(cost.byTable)).toBe(1);
    });
});

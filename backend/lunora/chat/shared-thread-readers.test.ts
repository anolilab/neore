/**
 * The readers the apps use (`getThreadUIMessages`, `getThreadWithData`, the prompt outline, the public share page) read a masked row of
 * a shared thread as `viewRowsFor` does: restored for its own author when their terms are on this shard, the label for anyone else,
 * and the author's own row as stored when their terms are on another shard (the web restores it with `restoreOwnText`). A public
 * viewer is nobody's author. The harness is one database, so a collaborator's terms living on another shard is not under test.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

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
const { encryptKey } = await import("../lib/encryption");
const { getThreadUIMessages } = await import("./functions");
const { getThreadPromptOutline } = await import("./prompt-outline");
const { getThreadWithData } = await import("./composite");
const { readPublicThread } = await import("./sharing");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const TOKEN = "public-token-1";
const LABEL = "[sensitive term]";
const OWNER_PLACEHOLDER = "⟦N0a1b2c3d⟧";
const COLLABORATOR_PLACEHOLDER = "⟦N4e5f6a7b⟧";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);

    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { isPublic: true, model: "m", publicAccessToken: TOKEN, status: "active", title: "t", userId: OWNER });
        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        await ctx.db.insert("aiUserPreferences", {
            sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
            userId: OWNER,
        });

        const prompt = async (order: number, userId: string, maskOwner: string, text: string) =>
            await ctx.db.insert("messages", {
                maskOwner,
                message: { content: text, role: "user" },
                order,
                status: "success",
                stepOrder: 0,
                text,
                threadId,
                tool: false,
                userId,
            });

        await prompt(0, OWNER, OWNER, `Write to ${OWNER_PLACEHOLDER}`);
        await prompt(1, COLLABORATOR, COLLABORATOR, `Hello ${COLLABORATOR_PLACEHOLDER}`);
    }) as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId } as never);

const uiPage = async (userId: string) =>
    JSON.stringify(
        (
            (await as(userId).query(
                getThreadUIMessages as never,
                {
                    paginationOpts: { cursor: null, numItems: 20 },
                    threadId,
                } as never,
            )) as { page: unknown[] }
        ).page,
    );

const withDataPage = async (userId: string) =>
    JSON.stringify(((await as(userId).query(getThreadWithData as never, { threadId } as never)) as { messages: { page: unknown[] } }).messages.page);

const outline = async (userId: string) =>
    JSON.stringify(((await as(userId).query(getThreadPromptOutline as never, { threadId } as never)) as { items: unknown[] }).items);

const publicPage = async () =>
    JSON.stringify(await harness.run((async (ctx: any) => await ctx.runQuery(readPublicThread, { publicAccessToken: TOKEN })) as never));

describe.each([
    ["getThreadUIMessages", uiPage],
    ["getThreadWithData", withDataPage],
    ["the prompt outline", outline],
])("%s in a shared thread", (_name, read) => {
    it("restores the owner's own row from their terms and shows the collaborator's row as the label", async () => {
        const seen = await read(OWNER);

        expect(seen).toContain("Anna Müller");
        expect(seen).not.toContain(OWNER_PLACEHOLDER);
        expect(seen).not.toContain(COLLABORATOR_PLACEHOLDER);
        expect(seen).toContain(LABEL);
    });

    it("shows the owner's row as the label to a collaborator, and keeps their own placeholders for the web to restore", async () => {
        const seen = await read(COLLABORATOR);

        expect(seen).not.toContain("Anna");
        expect(seen).not.toContain(OWNER_PLACEHOLDER);
        expect(seen).toContain(LABEL);
        expect(seen).toContain(COLLABORATOR_PLACEHOLDER);
    });
});

describe("the public share page of a shared thread", () => {
    it("shows every masked row as the label and holds no term", async () => {
        const seen = await publicPage();

        expect(seen).not.toContain("Anna");
        expect(seen).not.toContain("⟦N");
        expect(seen).toContain(LABEL);
    });
});

it("shows nothing on the public page of a chat that is being deleted for good, whose pages go one by one", async () => {
    await expect(publicPage()).resolves.toContain("m");
    await harness.run((async (ctx: any) => await ctx.db.patch("threads", threadId, { deletingAt: Date.now() })) as never);
    await expect(publicPage()).resolves.toBe("null");
});

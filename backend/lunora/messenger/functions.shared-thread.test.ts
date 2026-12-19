/**
 * A messenger message or notice saved into a thread others can read is stored masked with the bot owner's sensitive terms, naming
 * the owner, as every other writer of a shared thread does. A private thread, or an owner with no terms, stores the text as it is.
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

const { default: schema } = await import("../schema");
const { encryptKey } = await import("../lib/encryption");
const { completeMessengerMessage, saveMessengerMessage, saveMessengerNotice } = await import("./functions");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const SAID = "Please write to Anna Müller";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const setup = async ({ shared = true, terms = true }: { shared?: boolean; terms?: boolean } = {}) => {
    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "T", updatedAt: 1, userId: OWNER });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        }

        if (terms) {
            await ctx.db.insert("aiUserPreferences", {
                sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
                userId: OWNER,
            });
        }
    }) as never);
};

const rows = async () =>
    ((await harness.run((async (ctx: any) => await ctx.db.messages.findMany({ where: { threadId } })) as never)) as { page: Record<string, any>[] }).page;

const contentOf = (page: Record<string, any>[]) => JSON.stringify(page.map((row) => [row.text, row.message]));

describe("messenger writers in a shared thread", () => {
    it("masks a sender's message and names the owner", async () => {
        await setup();
        await harness.run((async (ctx: any) => await ctx.runMutation(saveMessengerMessage, { text: SAID, threadId, userId: OWNER })) as never);

        const page = await rows();

        expect(contentOf(page)).not.toContain("Anna");
        expect(contentOf(page)).toContain("0a1b2c3d");
        expect(page[0]!.maskOwner).toBe(OWNER);
    });

    it("masks the notice the bot owner is shown", async () => {
        await setup();
        await harness.run((async (ctx: any) => await ctx.runMutation(saveMessengerNotice, { text: SAID, threadId, userId: OWNER })) as never);

        const page = await rows();

        expect(contentOf(page)).not.toContain("Anna");
        expect(page[0]!.maskOwner).toBe(OWNER);
    });

    it("masks the text a media message is completed with", async () => {
        await setup();
        const saved = (await harness.run(
            (async (ctx: any) => await ctx.runMutation(saveMessengerMessage, { pending: true, text: "photo", threadId, userId: OWNER })) as never,
        )) as { messageId: string };

        await harness.run((async (ctx: any) => await ctx.runMutation(completeMessengerMessage, { messageId: saved.messageId, text: SAID })) as never);

        const page = await rows();

        expect(contentOf(page)).not.toContain("Anna");
        expect(page[0]!.maskOwner).toBe(OWNER);
    });

    it("keeps the text of a private thread", async () => {
        await setup({ shared: false });
        await harness.run((async (ctx: any) => await ctx.runMutation(saveMessengerMessage, { text: SAID, threadId, userId: OWNER })) as never);

        const page = await rows();

        expect(contentOf(page)).toContain("Anna Müller");
        expect(page[0]!.maskOwner).toBeUndefined();
    });

    it("keeps the text of an owner who holds no terms", async () => {
        await setup({ terms: false });
        await harness.run((async (ctx: any) => await ctx.runMutation(saveMessengerMessage, { text: SAID, threadId, userId: OWNER })) as never);

        expect(contentOf(await rows())).toContain("Anna Müller");
    });
});

/**
 * A local turn (the owner's text and their own local model's reply, saved from the browser) in a chat others can read is stored masked
 * with the owner's terms, naming them; a private chat keeps the text as it is.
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
const { saveLocalTurnHandler } = await import("./local-models");

const OWNER = "owner-user";
const MODEL = "custom:ollama/llama3.2:3b";
const ENTRY = { id: "0a1b2c3d", term: "Anna Müller" };

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const seed = async (shared: boolean): Promise<string> =>
    (await harness.run((async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

        await ctx.db.insert("aiUserPreferences", {
            customAIProviders: {
                ollama: {
                    enabled: true,
                    encryptedKey: "",
                    endpoint: ["http", "//localhost:11434/v1"].join(":"),
                    models: [{ id: "llama3.2:3b" }],
                    name: "Ollama",
                    type: "local-browser",
                },
            },
            sensitiveTermsEncrypted: await encryptKey(JSON.stringify([ENTRY]), "sensitive-terms"),
            userId: OWNER,
        });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "other" });
        }

        return threadId;
    }) as never)) as string;

const save = async (threadId: string) => {
    await harness.run(
        (async (ctx: any) =>
            await saveLocalTurnHandler(ctx, OWNER, {
                model: MODEL,
                outcome: "complete",
                prompt: "write to Anna Müller",
                reply: "Dear Anna Müller",
                threadId,
            } as never)) as never,
    );

    return (await harness.run((async (ctx: any) => await ctx.db.messages.findMany({ where: { threadId } })) as never)) as { page: Record<string, any>[] };
};

describe("saveLocalTurnHandler in a chat others can read", () => {
    it("stores the prompt and the reply masked, naming the owner", async () => {
        const { page } = await save(await seed(true));

        expect(page).toHaveLength(2);
        expect(JSON.stringify(page.map((row) => [row.text, row.message]))).not.toContain("Anna");
        expect(JSON.stringify(page.map((row) => row.message))).toContain("0a1b2c3d");
        expect(page.every((row) => row.maskOwner === OWNER)).toBe(true);
    });

    it("keeps the text of a private chat", async () => {
        const { page } = await save(await seed(false));

        expect(JSON.stringify(page.map((row) => row.message))).toContain("Anna Müller");
        expect(page.every((row) => row.maskOwner === undefined)).toBe(true);
    });
});

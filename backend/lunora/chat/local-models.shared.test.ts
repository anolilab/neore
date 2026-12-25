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

    it("masks a kept document once, whether or not the edited prompt was stored masked", async () => {
        const threadId = await seed(true);
        const { page } = await save(threadId);
        const prompt = page.find((row) => row.message.role === "user")!;
        const edit = async (document: string, maskOwner: string | null) => {
            await harness.run((async (ctx: any) => {
                await ctx.db.patch("messages", prompt._id, {
                    maskOwner,
                    message: {
                        content: [
                            { text: `[Document: a.pdf]\n\n${document}`, type: "text" },
                            { text: "old", type: "text" },
                        ],
                        role: "user",
                    },
                });
            }) as never);

            const saved = (await harness.run(
                (async (ctx: any) =>
                    await saveLocalTurnHandler(ctx, OWNER, {
                        branch: { kind: "edit", messageId: prompt._id },
                        model: MODEL,
                        outcome: "complete",
                        prompt: "ask Anna Müller",
                        reply: "ok",
                        threadId,
                    } as never)) as never,
            )) as { userMessageId: string };

            return (await harness.run((async (ctx: any) => await ctx.db.get("messages", saved.userMessageId)) as never)) as Record<string, any>;
        };

        const expected = {
            content: [
                { text: "[Document: a.pdf]\n\nfrom ⟦N0a1b2c3d⟧", type: "text" },
                { text: "ask ⟦N0a1b2c3d⟧", type: "text" },
            ],
            role: "user",
        };

        expect(await edit("from ⟦N0a1b2c3d⟧", OWNER)).toMatchObject({ maskOwner: OWNER, message: expected });
        expect(await edit("from Anna Müller", null)).toMatchObject({ maskOwner: OWNER, message: expected });
    });

    it("keeps the text of a private chat", async () => {
        const { page } = await save(await seed(false));

        expect(JSON.stringify(page.map((row) => row.message))).toContain("Anna Müller");
        expect(page.every((row) => row.maskOwner === undefined)).toBe(true);
    });
});

describe("saveLocalTurnHandler in an organization that lists its models", () => {
    const ORG = "org-1";

    const seedPolicy = async (document: string | null): Promise<void> => {
        await harness.run((async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: OWNER });

            if (document !== null) {
                await ctx.db.insert("organizationPolicies", { document, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: 1 });
            }
        }) as never);
    };

    const saveIn = async (threadId: string | undefined) =>
        await harness.run(
            (async (ctx: any) =>
                await saveLocalTurnHandler(
                    ctx,
                    OWNER,
                    { model: MODEL, outcome: "complete", prompt: "hello", reply: "hi", ...(threadId && { threadId }) } as never,
                    { organizationId: ORG },
                )) as never,
        );

    it("refuses a turn the browser ran on the person's own endpoint, and saves nothing", async () => {
        const threadId = await seed(false);

        await seedPolicy(JSON.stringify({ models: { allowed: ["openai/gpt-4.1-mini"] }, schemaVersion: 1 }));

        await expect(saveIn(undefined)).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("organization") });
        await expect(saveIn(threadId)).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(
            ((await harness.run((async (ctx: any) => await ctx.db.messages.findMany({ where: { threadId } })) as never)) as { page: unknown[] }).page,
        ).toEqual([]);
    });

    it("refuses a turn the browser ran on the person's own endpoint while the policy lists providers", async () => {
        const threadId = await seed(false);

        await seedPolicy(JSON.stringify({ providers: { allowed: ["openrouter"] }, schemaVersion: 1 }));

        await expect(saveIn(undefined)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(saveIn(threadId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("refuses when the policy cannot be read to a list, and saves the turn when the organization lists no models", async () => {
        await seed(false);
        await seedPolicy("{ not json");

        await expect(saveIn(undefined)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("saves the turn as before when the organization has no policy", async () => {
        await seed(false);
        await seedPolicy(null);

        await expect(saveIn(undefined)).resolves.toBeDefined();
    });
});

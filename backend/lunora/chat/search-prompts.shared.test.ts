/**
 * The composer's prompt search lists the caller's own prompts, and the draft takes one back. In a thread the caller shared the prompt is
 * stored masked with their terms, so it is listed with the terms put back, never as a placeholder. An admin acting as the caller reads
 * no person's terms: the same prompt reads with the label.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());
const session = vi.hoisted(() => {
    return { impersonatedBy: undefined as string | undefined };
});

vi.mock("../_generated/api", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) => {
        if (!context.auth.userId) {
            return null;
        }

        return {
            activeOrganization: { id: "org-1" },
            id: context.auth.userId,
            userId: context.auth.userId,
            ...(session.impersonatedBy && { impersonatedBy: session.impersonatedBy }),
        };
    };

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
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

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { encryptKey } = await import("../lib/encryption");
const { createSensitiveTermMask } = await import("./lib/sensitive-terms");
const { currentSentPrompt, searchSentPrompts } = await import("./functions");
const { typedTextColumn } = await import("../agent/shared");

beforeAll(async () => {
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
}, 30_000);

afterEach(() => {
    session.impersonatedBy = undefined;
});

const OWNER = "user-owner";
const ENTRY = { id: "0a1b2c3d", term: "Anna Müller" };

/** A thread the owner shared, with one masked prompt of theirs and their terms on this shard. */
const seed = async (harness: ReturnType<typeof lunoraTest>): Promise<string> => {
    const masked = createSensitiveTermMask([ENTRY]).mask("deploy for Anna Müller");

    return (await harness.run(async (context: any) => {
        const threadId = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "Shared", userId: OWNER });

        await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "user-other" });
        await context.db.insert("aiUserPreferences", {
            sensitiveTermsEncrypted: await encryptKey(JSON.stringify([ENTRY]), "sensitive-terms"),
            userId: OWNER,
        });

        const message = { content: masked, role: "user" };
        const typedText = typedTextColumn(message as never, masked);

        return await context.db.insert("messages", {
            createdAt: 100,
            maskOwner: OWNER,
            message,
            order: 0,
            status: "success",
            stepOrder: 0,
            text: masked,
            threadId,
            tool: false,
            userId: OWNER,
            ...(typedText !== undefined && { typedText }),
        });
    })) as string;
};

const read = async (harness: ReturnType<typeof lunoraTest>, messageId: string) => {
    const as = harness.withIdentity({ userId: OWNER } as never);
    const listed: any = await as.query(searchSentPrompts as never, { searchQuery: "deploy" } as never);

    return {
        current: (await as.query(currentSentPrompt as never, { messageId } as never)) as { text: string } | null,
        listed: listed.prompts.map((prompt: { text: string }) => prompt.text) as string[],
    };
};

describe("the prompt search in a thread the caller shared", () => {
    it("lists and returns the caller's prompt with their terms put back", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const { current, listed } = await read(harness, await seed(harness));

            expect(listed).toStrictEqual(["deploy for Anna Müller"]);
            expect(current).toMatchObject({ text: "deploy for Anna Müller" });
        } finally {
            harness.close();
        }
    });

    it("shows the label, not the term, to an admin acting as the caller", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const messageId = await seed(harness);

            session.impersonatedBy = "admin-1";
            const { current, listed } = await read(harness, messageId);

            expect(listed).toStrictEqual(["deploy for [sensitive term]"]);
            expect(current).toMatchObject({ text: "deploy for [sensitive term]" });
        } finally {
            harness.close();
        }
    });
});

describe("a prompt of a private chat", () => {
    it("is returned as typed, even when it holds a marker like a placeholder", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const typed = "deploy ⟦N0a1b2c3d⟧ as written";
            const messageId = (await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "Mine", userId: OWNER });

                await context.db.insert("aiUserPreferences", {
                    sensitiveTermsEncrypted: await encryptKey(JSON.stringify([ENTRY]), "sensitive-terms"),
                    userId: OWNER,
                });

                const message = { content: typed, role: "user" };

                return await context.db.insert("messages", {
                    createdAt: 100,
                    message,
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    text: typed,
                    threadId,
                    tool: false,
                    typedText: typedTextColumn(message as never, typed),
                    userId: OWNER,
                });
            })) as string;
            const { current, listed } = await read(harness, messageId);

            expect(listed).toStrictEqual([typed]);
            expect(current).toMatchObject({ text: typed });
        } finally {
            harness.close();
        }
    });
});

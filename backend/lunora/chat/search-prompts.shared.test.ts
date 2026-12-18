/**
 * The composer's prompt search lists the caller's own prompts, and the draft takes one back. In a thread the caller shared the prompt is
 * stored masked with their terms, so it is listed with the terms put back, never as a placeholder.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null;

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

const OWNER = "user-owner";
const ENTRY = { id: "0a1b2c3d", term: "Anna Müller" };

describe("the prompt search in a thread the caller shared", () => {
    it("lists and returns the caller's prompt with their terms put back", async () => {
        const masked = createSensitiveTermMask([ENTRY]).mask("deploy for Anna Müller");
        const harness = lunoraTest(schema as never);

        try {
            const messageId = await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { model: "gpt-4o", status: "active", title: "Shared", userId: OWNER });

                await context.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "write",
                    threadId,
                    userId: "user-other",
                });
                await context.db.insert("aiUserPreferences", {
                    sensitiveTermsEncrypted: await encryptKey(JSON.stringify([ENTRY]), "sensitive-terms"),
                    userId: OWNER,
                });

                const message = { content: masked, role: "user" };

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
                    ...(typedTextColumn(message as never, masked) !== undefined && { typedText: typedTextColumn(message as never, masked) }),
                });
            });
            const as = harness.withIdentity({ userId: OWNER } as never);
            const listed: any = await as.query(searchSentPrompts as never, { searchQuery: "deploy" } as never);

            expect(listed.prompts.map((prompt: { text: string }) => prompt.text)).toStrictEqual(["deploy for Anna Müller"]);
            expect(await as.query(currentSentPrompt as never, { messageId } as never)).toMatchObject({ text: "deploy for Anna Müller" });
        } finally {
            harness.close();
        }
    });
});

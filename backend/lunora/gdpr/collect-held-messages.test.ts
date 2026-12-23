/**
 * The export of teammate messages still waiting: the reply's owner gets them as they are shown them, the sender gets their own with
 * their terms put back, and a message that is no longer waiting is listed for neither.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

// The harness is one database for every shard, so a call to another shard runs in it.
const shard = vi.hoisted(() => {
    return { harness: undefined as any, unreachable: false };
});

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: never, args: never) => {
            if (shard.unreachable) {
                throw new Error("the owner's shard cannot be reached");
            }

            return await shard.harness.run(async (ctx: any) => await ctx.runQuery(reference, args));
        },
    };
});

const { listStartClaimRoutesForExport } = await import("../chat/start-claim");
const { getSensitiveTermsQuery } = await import("../chat/sensitive-terms-store");
const { createSensitiveTermMask } = await import("../chat/lib/sensitive-terms");
const { listHeldSteersForExport } = await import("../chat/teammate-steering");
const { encryptKey } = await import("../lib/encryption");
const { default: schema } = await import("../schema");
const { collectHeldMessages } = await import("./steps");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const ENTRY = { id: "0a1b2c3d", term: "Anna Müller" };

describe("collectHeldMessages", () => {
    it("lists a waiting message for the owner and for its sender, and nothing that stopped waiting", async () => {
        registry.set("chat_teammate_steering:listHeldSteersForExport", listHeldSteersForExport);
        registry.set("chat_start_claim:listStartClaimRoutesForExport", listStartClaimRoutesForExport);
        registry.set("chat_sensitive_terms_store:getSensitiveTermsQuery", getSensitiveTermsQuery);

        const masked = createSensitiveTermMask([ENTRY]).mask("Ask Anna Müller");
        const harness = lunoraTest(schema as never);

        shard.harness = harness;

        try {
            const threadId = await harness.run(async (context: any) => {
                const id = await context.db.insert("threads", { status: "active", title: "Shared", userId: OWNER });

                await context.db.insert("aiUserPreferences", {
                    sensitiveTermsEncrypted: await encryptKey(JSON.stringify([ENTRY]), "sensitive-terms"),
                    userId: COLLABORATOR,
                });
                await context.db.insert("startClaimRoutes", { accountId: COLLABORATOR, createdAt: 0, ownerId: OWNER, userId: COLLABORATOR });

                const reply = async (status: string, steers: unknown[]) =>
                    await context.db.insert("persistentStreams", {
                        expiresAt: Date.now() + 60_000,
                        messageId: `prompt-${status}`,
                        status,
                        steers,
                        streamingConfig: { contentType: "text", model: "test-model" },
                        threadId: id,
                        userId: OWNER,
                    });

                await reply("streaming", [
                    { authorId: COLLABORATOR, id: `${COLLABORATOR}:a`, sentAt: 7, status: "held", text: masked, windowMs: 8000 },
                    { authorId: COLLABORATOR, id: `${COLLABORATOR}:b`, status: "vetoed" },
                    { id: "own", status: "queued", text: "the owner's own steer" },
                ]);
                await reply("done", [{ authorId: COLLABORATOR, id: `${COLLABORATOR}:c`, sentAt: 8, status: "held", text: "left behind", windowMs: 0 }]);

                return id as string;
            });
            const run = async (userId: string): Promise<any> =>
                await harness.action(async (context: any) => await context.runAction(collectHeldMessages, { userId }));

            const owner = await run(OWNER);
            const collaborator = await run(COLLABORATOR);

            expect(owner.received).toStrictEqual([{ createdAt: 7, text: "Ask [sensitive term]", threadId }]);
            expect(collaborator.sent).toStrictEqual([{ createdAt: 7, text: "Ask Anna Müller", threadId }]);

            shard.unreachable = true;

            expect(await run(COLLABORATOR)).toMatchObject({ sent: [], unreadableOwners: 1 });
        } finally {
            shard.harness = undefined;
            shard.unreachable = false;
            harness.close();
        }
    });
});

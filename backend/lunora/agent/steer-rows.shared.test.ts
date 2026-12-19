/**
 * A steer is the run's user's own text, written under the reply so far. In a thread others can read it is stored masked with that
 * person's terms, naming them; when their terms are on another shard it is not written at all (the steer stays queued and goes out as an
 * ordinary message).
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

const shard = vi.hoisted(() => {
    return { current: undefined as string | undefined };
});

vi.mock("../lib/shard-context", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-context")>()),
        servesUser: (userId: string) => shard.current === undefined || shard.current === userId,
    };
});

const { default: schema } = await import("../schema");
const { encryptKey } = await import("../lib/encryption");
const { addMessagesHandler } = await import("./messages");
const { insertSteerRow } = await import("./steer-rows");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const SAID = "use Anna Müller's file";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let pendingId: string;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    shard.current = undefined;
});

afterEach(() => {
    harness.close();
});

const setup = async ({ shared = true, withTerms = true }: { shared?: boolean; withTerms?: boolean } = {}) => {
    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        }

        if (withTerms) {
            await ctx.db.insert("aiUserPreferences", {
                sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
                userId: OWNER,
            });
        }

        const prompt = await ctx.db.insert("messages", {
            message: { content: "go", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: false,
            userId: OWNER,
        });
        const step = await addMessagesHandler(ctx, {
            messages: [
                { message: { content: [{ text: "ok", type: "text" }], role: "assistant" } },
                { message: { content: [], role: "assistant" }, status: "pending" },
            ],
            promptMessageId: prompt,
            threadId,
            userId: OWNER,
        } as never);

        pendingId = step.messages[1]!._id;
    }) as never);
};

const steer = async (userId: string) =>
    (await harness.run(
        (async (ctx: any) => await insertSteerRow(ctx, { pendingMessageId: pendingId, text: SAID, threadId: threadId as never, userId })) as never,
    )) as {
        messageId: string;
    } | null;

const row = async (id: string) => (await harness.run((async (ctx: any) => await ctx.db.get("messages", id)) as never)) as Record<string, any>;

describe("insertSteerRow in a shared thread", () => {
    it("stores the steer masked with its author's terms, naming them", async () => {
        await setup();
        const saved = await steer(OWNER);
        const stored = await row(saved!.messageId);

        expect(JSON.stringify(stored.message)).not.toContain("Anna");
        expect(JSON.stringify(stored.message)).toContain("0a1b2c3d");
        expect(stored.maskOwner).toBe(OWNER);
    });

    it("keeps the steer of a private thread, or of a person with no terms, as it is", async () => {
        await setup({ shared: false });

        const saved = await steer(OWNER);
        const stored = await row(saved!.messageId);

        expect(JSON.stringify(stored.message)).toContain("Anna Müller");
    });

    it("writes nothing when the author's terms are on another shard, so the steer stays queued", async () => {
        shard.current = OWNER;
        await setup({ withTerms: false });

        expect(await steer(COLLABORATOR)).toBeNull();
        const pending = await row(pendingId);

        expect(pending.status).toBe("pending");
    });
});

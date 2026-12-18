/**
 * `finalizeMessage` saves a pending reply from its stream's deltas when the run ended before the step was saved. The deltas hold the
 * author's text with their terms restored, so in a thread others can read the saved row is masked with the author's terms, or the
 * reply ends as failed when those terms live on another shard. A private thread stores the text as it is.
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
    const actual = await importOriginal<typeof import("../lib/shard-context")>();

    return {
        ...actual,
        servesUser: (userId: string) => shard.current === undefined || shard.current === userId,
    };
});

const { default: schema } = await import("../schema");
const { encryptKey } = await import("../lib/encryption");
const { finalizeMessage } = await import("./messages");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const SAID = "I will write to Anna Müller";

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

/** A pending reply by `author` whose stream holds `SAID` as deltas. */
const setup = async ({ author, ownerTerms = false, shared = true }: { author: string; ownerTerms?: boolean; shared?: boolean }) => {
    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { createdAt: 1, status: "running", title: "T", updatedAt: 1, userId: OWNER });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        }

        if (ownerTerms) {
            await ctx.db.insert("aiUserPreferences", {
                sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
                userId: OWNER,
            });
        }

        pendingId = await ctx.db.insert("messages", {
            message: { content: [], role: "assistant" },
            order: 1,
            status: "pending",
            stepOrder: 0,
            text: "",
            threadId,
            tool: false,
            userId: author,
        });

        const innerStreamId = await ctx.db.insert("streamingMessages", {
            format: "UIMessageChunk",
            order: 1,
            state: { kind: "streaming", lastHeartbeat: 1 },
            stateKind: "streaming",
            stepOrder: 0,
            threadId,
            userId: author,
        });

        await ctx.db.insert("streamDeltas", {
            end: 3,
            parts: [
                { id: "t", type: "text-start" },
                { delta: SAID, id: "t", type: "text-delta" },
                { id: "t", type: "text-end" },
            ],
            start: 0,
            streamId: innerStreamId,
        });
    }) as never);
};

const finalize = async () => {
    await harness.run((async (ctx: any) => await ctx.runMutation(finalizeMessage, { messageId: pendingId, result: { status: "success" } })) as never);

    return (await harness.run((async (ctx: any) => await ctx.db.messages.findMany({ where: { threadId } })) as never)) as { page: Record<string, any>[] };
};

const storedText = (rows: { page: Record<string, any>[] }) => JSON.stringify(rows.page.map((row) => row.message));

describe("finalizeMessage from a stream's deltas", () => {
    it("stores the text masked with the owner's terms in a shared thread, naming the owner", async () => {
        await setup({ author: OWNER, ownerTerms: true });
        const rows = await finalize();

        expect(storedText(rows)).not.toContain("Anna");
        expect(storedText(rows)).toContain("0a1b2c3d");
        expect(rows.page.some((row) => row.maskOwner === OWNER)).toBe(true);
    });

    it("keeps the text of an owner who holds no terms", async () => {
        await setup({ author: OWNER });

        expect(storedText(await finalize())).toContain("Anna Müller");
    });

    it("keeps the text of a private thread", async () => {
        await setup({ author: OWNER, ownerTerms: true, shared: false });

        expect(storedText(await finalize())).toContain("Anna Müller");
    });

    it("keeps no text of a collaborator whose terms are on another shard, and ends the reply as failed", async () => {
        shard.current = OWNER;
        await setup({ author: COLLABORATOR });
        const rows = await finalize();

        expect(storedText(rows)).not.toContain("Anna");
        expect(rows.page.find((row) => row._id === pendingId)).toMatchObject({ status: "failed" });
    });
});

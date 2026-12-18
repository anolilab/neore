/**
 * The text of a reply being written (`getStreamBody`, `listDeltas`) is its author's alone in a thread others can read: the stream
 * holds the author's terms restored, and only the saved row is masked. A private thread, and an owner with no terms, read as before.
 * The harness is one database, so a collaborator's terms living on another shard is not under test.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../../schema");
const { encryptKey } = await import("../../lib/encryption");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const OUTSIDER = "outsider";
const REPLY = "Anna Müller wrote this";

let getStreamBody: unknown;
let listDeltas: unknown;
let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let streamId: string;
let innerStreamId: string;

beforeAll(async () => {
    const streaming = await import("../streaming/index");
    const streams = await import("../../agent/streams");

    registerModule(registry, "chat_streaming_persistent_library", await import("../streaming/persistent/library"));
    registerModule(registry, "agent_streams", streams);
    getStreamBody = streaming.getStreamBody;
    listDeltas = streams.listDeltas;
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId } as never);

/** A thread of OWNER with a running reply by `author`: its chunk and delta hold the restored text. */
const setup = async ({
    author,
    isPublic = false,
    ownerTerms = false,
    shared = true,
}: {
    author: string;
    isPublic?: boolean;
    ownerTerms?: boolean;
    shared?: boolean;
}) => {
    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { createdAt: 1, isPublic, status: "running", title: "T", updatedAt: 1, userId: OWNER });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        }

        if (ownerTerms) {
            await ctx.db.insert("aiUserPreferences", {
                sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
                userId: OWNER,
            });
        }

        streamId = await ctx.db.insert("persistentStreams", {
            expiresAt: Date.now() + 60_000,
            messageId: "m1",
            runSeq: 1,
            status: "streaming",
            streamingConfig: { contentType: "text", model: "m" },
            threadId,
            userId: author,
        });
        await ctx.db.insert("persistentChunks", { reasoning: "thinking of Anna Müller", seq: 0, streamId, text: REPLY });
        innerStreamId = await ctx.db.insert("streamingMessages", {
            order: 0,
            state: { kind: "streaming", lastHeartbeat: 1 },
            stateKind: "streaming",
            stepOrder: 0,
            threadId,
            userId: author,
        });
        await ctx.db.insert("streamDeltas", { end: 1, parts: [{ id: "t", type: "text-start" }], start: 0, streamId: innerStreamId });
    }) as never);
};

const bodyFor = async (userId: string | null) =>
    (await (userId ? as(userId) : harness).query(getStreamBody as never, { streamId } as never)) as { reasoning: string; status: string; text: string };

const deltasFor = async (userId: string) =>
    (await as(userId).query(listDeltas as never, { cursors: [{ cursor: 0, streamId: innerStreamId }], threadId } as never)) as unknown[];

describe("the live text of a reply in a shared thread", () => {
    it("is the author's own: the owner reads it, the status stays for everyone", async () => {
        await setup({ author: OWNER, ownerTerms: true });

        expect(await bodyFor(OWNER)).toMatchObject({ status: "streaming", text: REPLY });
        expect(await bodyFor(COLLABORATOR)).toMatchObject({ reasoning: "", status: "streaming", text: "" });
    });

    it("is hidden from the owner when a collaborator wrote it", async () => {
        await setup({ author: COLLABORATOR });

        expect(await bodyFor(COLLABORATOR)).toMatchObject({ text: REPLY });
        expect(await bodyFor(OWNER)).toMatchObject({ reasoning: "", status: "streaming", text: "" });
    });

    it("is hidden from a viewer of a public thread", async () => {
        await setup({ author: OWNER, isPublic: true, ownerTerms: true, shared: false });

        expect(await bodyFor(OUTSIDER)).toMatchObject({ reasoning: "", text: "" });
        expect(await bodyFor(OWNER)).toMatchObject({ text: REPLY });
    });

    it("stays visible to the others when the owner who wrote it has no terms", async () => {
        await setup({ author: OWNER });

        expect(await bodyFor(COLLABORATOR)).toMatchObject({ text: REPLY });
    });

    it("is unchanged in a private thread", async () => {
        await setup({ author: OWNER, ownerTerms: true, shared: false });

        expect(await bodyFor(OWNER)).toMatchObject({ text: REPLY });
    });
});

describe("the deltas of a reply in a shared thread", () => {
    it("are the author's alone", async () => {
        await setup({ author: COLLABORATOR });

        expect(await deltasFor(COLLABORATOR)).toHaveLength(1);
        expect(await deltasFor(OWNER)).toEqual([]);
    });

    it("are read by the owner who wrote them and holds no terms", async () => {
        await setup({ author: OWNER });

        expect(await deltasFor(COLLABORATOR)).toHaveLength(1);
    });

    it("are hidden from a collaborator when the owner who wrote them holds terms", async () => {
        await setup({ author: OWNER, ownerTerms: true });

        expect(await deltasFor(COLLABORATOR)).toEqual([]);
        expect(await deltasFor(OWNER)).toHaveLength(1);
    });

    it("are unchanged in a private thread", async () => {
        await setup({ author: OWNER, ownerTerms: true, shared: false });

        expect(await deltasFor(OWNER)).toHaveLength(1);
    });
});

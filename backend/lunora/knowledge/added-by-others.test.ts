/**
 * `knowledgeFiles.addedByOthersAt`: a file added to the person's own knowledge base from a sign-in not their own (an admin acting as
 * them, a browser extension's grant, one that cannot be confirmed) is flagged by every writer, and the person's own add is not.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sessionOf } from "../../test/signed-in";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { getSessionOrganizationForCap } from "../auth/session-organization";
import schema from "../schema";
import { addUrl, insertStoredDocuments, storeDocumentBatch } from "./documents";
import { addFile } from "./functions";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let USER: string;

const insertSession = async (fields: Record<string, unknown> = {}): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", {
                createdAt: 1,
                expiresAt: Date.UTC(9000, 0),
                token: `token-${String(Math.random())}`,
                updatedAt: 1,
                userId: USER,
                ...fields,
            }),
    )) as string;

/** The owner signed in on the web, and an admin acting as them. */
const own = async () => harness.withIdentity({ sessionId: await sessionOf(harness, USER), userId: USER } as never);
const impersonating = async () => harness.withIdentity({ sessionId: await insertSession({ impersonatedBy: "admin-1" }), userId: USER } as never);

const flags = async (): Promise<Record<string, boolean>> => {
    const rows = (await harness.run(async (ctx: any) => await ctx.db.query("knowledgeFiles").collect())) as { addedByOthersAt?: number; name: string }[];

    return Object.fromEntries(rows.map((row) => [row.name, row.addedByOthersAt !== undefined]));
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    USER = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

describe("addUrl", () => {
    it("flags a page added from an admin acting as the owner, and not the owner's own", async () => {
        expect.assertions(1);

        const owner = await own();
        const admin = await impersonating();

        await owner.mutation(addUrl, { url: "https://example.com/own" });
        await admin.mutation(addUrl, { url: "https://example.com/theirs" });

        await expect(flags()).resolves.toStrictEqual({ "example.com/own": false, "example.com/theirs": true });
    });
});

describe("addFile", () => {
    const vaultFile = async (name: string): Promise<Id<"files">> =>
        (await harness.run(
            async (ctx: any) => await ctx.db.insert("files", { key: `vault/${name}`, name, size: 3, type: "text/plain", userId: USER }),
        )) as Id<"files">;
    const add = async (caller: Awaited<ReturnType<typeof own>>, name: string) =>
        await caller.mutation(addFile, { mimeType: "text/plain", name, size: 3, vaultFileId: await vaultFile(name) });

    it("flags a file added from an admin acting as the owner, and not the owner's own", async () => {
        expect.assertions(1);

        await add(await own(), "own.txt");
        await add(await impersonating(), "theirs.txt");

        await expect(flags()).resolves.toStrictEqual({ "own.txt": false, "theirs.txt": true });
    });

    it("flags a file the public API adds with an API key, which names no sign-in", async () => {
        expect.assertions(1);

        await add(harness.withIdentity({ apiKeyId: "key-1", authMethod: "api_key", userId: USER } as never), "by-key.txt");

        await expect(flags()).resolves.toStrictEqual({ "by-key.txt": true });
    });
});

describe(storeDocumentBatch, () => {
    /** An action's context over the harness: storage in memory, the internal functions it calls run as in production. */
    const actionCtx = (identity: Record<string, unknown> | null) => {
        const functions: Record<string, unknown> = {
            [(internal.auth.session_organization.getSessionOrganizationForCap as { __lunoraRef: string }).__lunoraRef]: getSessionOrganizationForCap,
            [(internal.knowledge.documents.insertStoredDocuments as { __lunoraRef: string }).__lunoraRef]: insertStoredDocuments,
        };
        const run = (kind: "runMutation" | "runQuery") => async (reference: { __lunoraRef: string }, args: unknown) =>
            await harness.run(async (ctx: any) => await ctx[kind](functions[reference.__lunoraRef], args));

        return {
            auth: { getIdentity: async () => identity },
            runMutation: run("runMutation"),
            runQuery: run("runQuery"),
            storage: { delete: async () => undefined, store: async () => undefined },
        } as never;
    };
    const store = async (identity: Record<string, unknown> | null, name: string) =>
        await storeDocumentBatch(actionCtx(identity), { tier: "free", userId: USER }, [{ content: "Words.", encoding: "utf8", mimeType: "text/plain", name }]);

    it("flags a batch sent from an admin acting as the owner, and not the owner's own", async () => {
        expect.assertions(1);

        await store({ sessionId: await sessionOf(harness, USER) }, "own.txt");
        await store({ sessionId: await insertSession({ impersonatedBy: "admin-1" }) }, "theirs.txt");

        await expect(flags()).resolves.toStrictEqual({ "own.txt": false, "theirs.txt": true });
    });

    it("flags a batch from a sign-in that cannot be confirmed", async () => {
        expect.assertions(1);

        await store(null, "unknown.txt");

        await expect(flags()).resolves.toStrictEqual({ "unknown.txt": true });
    });
});

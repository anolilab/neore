/* eslint-disable unicorn/no-await-expression-member -- reading one field of an awaited row keeps each assertion on one line */
/**
 * What a person wrote on someone else's page sits on that owner's shard, so their account erasure and their export must go there: also once
 * their access was removed, and for what a guest wrote before it merged into the account.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { collectPagesForExport, deleteUserPages, erasePageTracesOnOwnerShards } from "./gdpr";
import { redeemPageInvite } from "./sharing";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "pages_gdpr", await import("./gdpr"));
});

const shards = vi.hoisted(() => {
    return { called: [] as string[] };
});

/** The harness is one database, so a call on another shard is one here; the shards asked for are what tells them apart. */
vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: { kind: string }, args: Record<string, unknown>, { shardKey }: { shardKey: string }) => {
            shards.called.push(shardKey);

            return await run(async (ctx) => await (reference.kind === "query" ? ctx.runQuery(reference, args) : ctx.runMutation(reference, args)));
        },
    };
});

const OWNER = "owner";
const WRITER = "writer";
const GUEST = "guest";
const OTHER = "other";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    shards.called = [];
});

afterEach(() => {
    harness.close();
});

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(callback as never)) as T;

/** A page of `ownerId` that `authorId` joined by an invite and commented on. */
const joinAndWrite = async (ownerId: string, authorId: string): Promise<string> =>
    await run(async (ctx) => {
        const pageId = await ctx.db.insert("pages", {
            content: "",
            contentRevision: 0,
            createdAt: 1,
            order: 1,
            revision: 0,
            title: "Plan",
            updatedAt: 1,
            userId: ownerId,
        });
        const token = `token-${ownerId}-${authorId}-${String(Math.random())}`;
        const { sha256Hex } = await import("../lib/crypto");

        await ctx.db.insert("pageInvites", {
            createdAt: 1,
            expiresAt: Date.now() + 60_000,
            ownerId,
            pageId,
            permission: "comment",
            status: "pending",
            tokenHash: await sha256Hex(token),
            userId: ownerId,
        });
        await ctx.runMutation(redeemPageInvite, { token, userId: authorId });
        await ctx.db.insert("pageComments", {
            anchorText: "the owner's words",
            authorName: "Real Name",
            body: `by ${authorId}`,
            commentId: `c-${authorId}`,
            createdAt: 1,
            pageId,
            status: "open",
            userId: authorId,
        });
        await ctx.db.insert("pageVersions", { createdAt: 1, pageId, reason: "edit", title: "Plan", updatedAt: 1, userId: authorId });

        return pageId as string;
    });

const sweep = async (userId: string): Promise<void> => {
    for (let round = 0; round < 10; round += 1) {
        const { hasMore } = (await harness.action(async (ctx: any) => await ctx.runAction(erasePageTracesOnOwnerShards, { userId }))) as { hasMore: boolean };

        if (!hasMore) {
            return;
        }
    }

    throw new Error("the sweep did not end in 10 rounds");
};

const left = async () =>
    await run(async (ctx) => {
        const comments = await ctx.db.query("pageComments").collect();
        const versions = await ctx.db.query("pageVersions").collect();
        const { page: invites } = await ctx.db.pageInvites.findMany({});

        return {
            comments: comments.map((row: { userId: string }) => row.userId).toSorted((a: string, b: string) => a.localeCompare(b)),
            invites: invites.map((row: { acceptedBy: string }) => row.acceptedBy).toSorted((a: string, b: string) => a.localeCompare(b)),
            versions: versions.map((row: { userId: string }) => row.userId).toSorted((a: string, b: string) => a.localeCompare(b)),
        };
    });

describe("erasing what a person wrote on other people's pages", () => {
    it("goes to each owner's shard, also when their access was removed before, and leaves other authors alone", async () => {
        await joinAndWrite(OWNER, WRITER);
        await joinAndWrite(OWNER, WRITER);
        await joinAndWrite(OWNER, OTHER);
        await joinAndWrite("second-owner", WRITER);
        await run(async (ctx) => {
            const { page } = await ctx.db.pageAccess.findMany({ where: { userId: WRITER } });

            for (const grant of page) {
                await ctx.db.delete("pageAccess", grant._id);
            }
        });

        await sweep(WRITER);

        expect(new Set(shards.called)).toStrictEqual(new Set([OWNER, "second-owner"]));
        expect(await left()).toStrictEqual({ comments: [OTHER], invites: [OTHER], versions: ["deleted-user", "deleted-user", "deleted-user", OTHER] });
    });

    it("finds what a guest wrote before it became the account, and what the account wrote after", async () => {
        const pageId = await joinAndWrite(OWNER, GUEST);

        await run(async (ctx) => {
            await ctx.db.insert("pageComments", {
                authorName: "Real Name",
                body: "later",
                commentId: "c-2",
                createdAt: 2,
                pageId,
                status: "open",
                userId: WRITER,
            });

            // As the merge does (`lib/account-merge.ts`): the invite follows the account, the comment keeps the guest's id.
            const { page } = await ctx.db.pageInvites.findMany({ where: { acceptedBy: GUEST } });

            await ctx.db.patch("pageInvites", page[0]._id, { acceptedBy: WRITER });
        });

        const exported = (await harness.action(async (ctx: any) => await ctx.runAction(collectPagesForExport, { userId: WRITER }))) as {
            commentsOnOthersPages: Record<string, unknown>[];
        };

        expect(new Set(exported.commentsOnOthersPages.map((comment) => comment["body"]))).toStrictEqual(new Set([`by ${GUEST}`, "later"]));

        await sweep(WRITER);

        expect(await left()).toStrictEqual({ comments: [], invites: [], versions: ["deleted-user"] });
    });

    it("keeps an owner's invites until that shard is done, when one action cannot reach every owner", async () => {
        for (let index = 0; index < 25; index += 1) {
            await joinAndWrite(`owner-${String(index)}`, WRITER);
        }

        await sweep(WRITER);

        expect(new Set(shards.called).size).toBe(25);
        expect((await left()).comments).toStrictEqual([]);
        expect((await left()).invites).toStrictEqual([]);
    });

    it("keeps the invite another person accepted when its maker is erased, without the maker's id", async () => {
        await joinAndWrite(OWNER, WRITER);
        await run(async (ctx) => {
            const { page } = await ctx.db.pageInvites.findMany({});

            // Made by an admin grantee of the page.
            await ctx.db.patch("pageInvites", page[0]._id, { userId: OTHER });
            await ctx.runMutation(deleteUserPages, { userId: OTHER });
        });

        expect(await run(async (ctx) => (await ctx.db.pageInvites.findMany({})).page)).toMatchObject([{ acceptedBy: WRITER, userId: "deleted-user" }]);

        await sweep(WRITER);

        expect((await left()).comments).toStrictEqual([]);
    });
});

describe("exporting what a person wrote on other people's pages", () => {
    it("reads each owner's shard once, and leaves out the owner's words the comment quotes", async () => {
        await joinAndWrite(OWNER, WRITER);
        await joinAndWrite(OWNER, WRITER);
        await joinAndWrite(OWNER, OTHER);

        const exported = (await harness.action(async (ctx: any) => await ctx.runAction(collectPagesForExport, { userId: WRITER }))) as {
            commentsOnOthersPages: Record<string, unknown>[];
        };

        expect(shards.called).toStrictEqual([OWNER]);
        expect(exported.commentsOnOthersPages.map((comment) => comment["body"])).toStrictEqual([`by ${WRITER}`, `by ${WRITER}`]);
        expect(JSON.stringify(exported.commentsOnOthersPages)).not.toContain("the owner's words");
    });
});

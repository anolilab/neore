/**
 * `deleteAttachments` deletes audited `files` rows one at a time. In parallel the
 * audit trigger nests past its recursion limit on more than about a dozen rows and
 * the whole delete rolls back.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { deleteAttachments, discardUnfiledVaultFile, getAttachmentsForUser } from "./functions";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const OWNER = "user-owner";
const TOO_MANY_IDS = /array length <= 100/u;
const ROWS = 60;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("deleteAttachments", () => {
    it(`deletes ${String(ROWS)} attachments in one call`, async () => {
        const ids = await harness.run(async (ctx: any) => {
            const inserted: string[] = [];

            for (let index = 0; index < ROWS; index += 1) {
                inserted.push(await ctx.db.insert("files", { chatId: "chat-1", name: `f${String(index)}`, size: 1, type: "text/plain", userId: OWNER }));
            }

            return inserted;
        });

        await harness.withIdentity({ userId: OWNER } as never).mutation(deleteAttachments as never, { attachmentIds: ids } as never);

        const remaining = await harness.run(async (ctx: any) => await Promise.all(ids.map(async (id) => await ctx.db.get("files", id))));

        expect(remaining.filter(Boolean)).toHaveLength(0);
    });

    it("deletes an attachment that sits past a long history of other files", async () => {
        const { attachment } = await harness.run(async (ctx: any) => {
            for (let index = 0; index < 2100; index += 1) {
                await ctx.db.insert("files", { name: `u${String(index)}`, size: 1, type: "text/plain", userId: OWNER });
            }

            return { attachment: await ctx.db.insert("files", { chatId: "chat-1", name: "late.txt", size: 1, type: "text/plain", userId: OWNER }) };
        });

        await harness.withIdentity({ userId: OWNER } as never).mutation(deleteAttachments as never, { attachmentIds: [attachment] } as never);

        expect(await harness.run(async (ctx: any) => Boolean(await ctx.db.get("files", attachment)))).toBe(false);
    });

    it("refuses a list of more than 100 ids, so one call reads a bounded number of rows", async () => {
        const attachmentIds = Array.from({ length: 101 }, (_, index) => `id-${String(index)}`);

        await expect(harness.withIdentity({ userId: OWNER } as never).mutation(deleteAttachments as never, { attachmentIds } as never)).rejects.toThrow(
            /array length <= 100/u,
        );
    });

    it("leaves another user's attachment and a malformed id alone", async () => {
        const { other } = await harness.run(async (ctx: any) => {
            return { other: await ctx.db.insert("files", { chatId: "chat-2", name: "o.txt", size: 1, type: "text/plain", userId: "user-other" }) };
        });

        await harness.withIdentity({ userId: OWNER } as never).mutation(deleteAttachments as never, { attachmentIds: [other, "not-an-id"] } as never);

        expect(await harness.run(async (ctx: any) => Boolean(await ctx.db.get("files", other)))).toBe(true);
    });

    it("leaves an unfiled chat-less upload alone, even when its id is requested (only chat attachments are deletable here)", async () => {
        const { orphan } = await harness.run(async (ctx: any) => {
            return { orphan: await ctx.db.insert("files", { key: "k1", name: "a.txt", size: 1, type: "text/plain", userId: OWNER }) };
        });

        await harness.withIdentity({ userId: OWNER } as never).mutation(deleteAttachments as never, { attachmentIds: [orphan] } as never);

        expect(await harness.run(async (ctx: any) => Boolean(await ctx.db.get("files", orphan)))).toBe(true);
    });
});

describe("discardUnfiledVaultFile", () => {
    const discard = async (fileId: string, userId = OWNER) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(discardUnfiledVaultFile, { fileId, userId }));
    const exists = async (id: string) => await harness.run(async (ctx: any) => Boolean(await ctx.db.get("files", id)));

    it("deletes an unfiled chat-less file of the user", async () => {
        const id = await harness.run(
            async (ctx: any) => await ctx.db.insert("files", { key: "k1", name: "a.txt", size: 1, type: "text/plain", userId: OWNER }),
        );

        await discard(id);

        expect(await exists(id)).toBe(false);
    });

    it("leaves a file a knowledge file points at", async () => {
        const id = await harness.run(async (ctx: any) => {
            const fileId = await ctx.db.insert("files", { key: "k2", name: "b.txt", size: 1, type: "text/plain", userId: OWNER });

            await ctx.db.insert("knowledgeFiles", {
                createdAt: 1,
                mimeType: "text/plain",
                name: "b.txt",
                size: 1,
                status: "pending",
                userId: OWNER,
                vaultFileId: fileId,
            });

            return fileId;
        });

        await discard(id);

        expect(await exists(id)).toBe(true);
    });

    it("leaves a file held by a chat, a file in a folder, and another user's file", async () => {
        const { chat, filed, other } = await harness.run(async (ctx: any) => {
            const folderId = await ctx.db.insert("folders", { name: "f", userId: OWNER });

            return {
                chat: await ctx.db.insert("files", { chatId: "chat-1", key: "k3", name: "c.txt", size: 1, type: "text/plain", userId: OWNER }),
                filed: await ctx.db.insert("files", { folderId, key: "k4", name: "d.txt", size: 1, type: "text/plain", userId: OWNER }),
                other: await ctx.db.insert("files", { key: "k5", name: "e.txt", size: 1, type: "text/plain", userId: "user-other" }),
            };
        });

        await discard(chat);
        await discard(filed);
        await discard(other);

        expect([await exists(chat), await exists(filed), await exists(other)]).toEqual([true, true, true]);
    });

    it("finds a file under more than 2000 newer attachments", async () => {
        const { target } = await harness.run(async (ctx: any) => {
            const first = await ctx.db.insert("files", { key: "k-first", name: "t.txt", size: 1, type: "text/plain", userId: OWNER });

            for (let index = 0; index < 2100; index += 1) {
                await ctx.db.insert("files", { chatId: "chat-1", name: `f${String(index)}`, size: 1, type: "text/plain", userId: OWNER });
            }

            return { target: first };
        });

        await discard(target);

        expect(await exists(target)).toBe(false);
    });
});

describe("listing a person's attachments", () => {
    const insertMany = async (rows: ReadonlyArray<{ chatId?: string; name: string; userId: string }>) =>
        await harness.run(async (ctx: any) => {
            const ids: string[] = [];

            for (const row of rows) {
                ids.push(await ctx.db.insert("files", { size: 1, type: "text/plain", ...row }));
            }

            return ids;
        });

    it("lists the newest attachments of a person with more than 2000, whichever chat holds them", async () => {
        const chats = ["chat-a", "chat-b", "chat-c", "chat-d", "chat-e", "chat-f", "chat-g", "chat-h", "chat-i", "chat-j"];
        const older = chats.flatMap((chatId) =>
            Array.from({ length: 210 }, (_, index) => {
                return { chatId, name: `${chatId}-${String(index)}`, userId: OWNER };
            }),
        );

        await insertMany(older);

        // Rows written in one millisecond have no order of their own: the newest is written later.
        vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ["Date"] });

        const [newest] = await insertMany([{ chatId: "chat-z", name: "newest.txt", userId: OWNER }]);

        vi.useRealTimers();

        const rows = (await harness.withIdentity({ userId: OWNER } as never).query(getAttachmentsForUser as never, {} as never)) as { _id: string }[];

        expect(rows).toHaveLength(500);
        expect(rows[0]?._id).toBe(newest);
    });

    it("finds an attachment under more than 500 newer uploads", async () => {
        const [attachment] = await insertMany([
            { chatId: "chat-1", name: "old.txt", userId: OWNER },
            ...Array.from({ length: 520 }, (_, index) => {
                return { name: `u${String(index)}`, userId: OWNER };
            }),
        ]);

        const rows = (await harness.withIdentity({ userId: OWNER } as never).query(getAttachmentsForUser as never, {} as never)) as { _id: string }[];

        expect(rows.map((row) => row._id)).toEqual([attachment]);
    });
});

/**
 * Media that has not passed the safety check stays out of every view a non-member reads: the public share page, and the redacted
 * in-app view (`getThreadWithData`, `getThreadUIMessages`). Run on STORED rows through the real handlers: a stored message has no
 * `metadata`, its files are in the row's own `fileIds` column, and a reply's rows are merged into one message by `toUIMessages`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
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

const { measureDb, warmGlobalDb } = await import("../../test/db-cost");
const { default: schema } = await import("../schema");
const { getThreadWithData } = await import("./composite");
const { getThreadUIMessages } = await import("./functions");
const { readPublicThread } = await import("./sharing");

const OWNER = "owner";
const STRANGER = "stranger";
const TOKEN = "public-token-1";
const TEXT = "Here is your picture";

interface Part {
    nsfwStatus?: string;
    text?: string;
    type: string;
    url?: string;
}

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let fileCount = 0;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    fileCount = 0;

    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { isPublic: true, model: "m", publicAccessToken: TOKEN, status: "active", title: "t", userId: OWNER });
    }) as never);
});

afterEach(() => {
    harness.close();
});

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);

/** A `chatFiles` row; `status: undefined` is a file that was never judged. */
const addFile = async (status?: string): Promise<string> => {
    fileCount += 1;

    return await run(
        async (ctx) =>
            await ctx.db.insert("chatFiles", {
                hash: `hash-${String(fileCount)}`,
                lastTouchedAt: 0,
                mediaType: "image/png",
                refcount: 1,
                storageId: `agent-files/key-${String(fileCount)}`,
                ...(status && { nsfwStatus: status }),
            }),
    );
};

const addRow = async (role: "assistant" | "user", order: number, stepOrder: number, content: unknown, extra: Record<string, unknown> = {}) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content, role },
                order,
                status: "success",
                stepOrder,
                text: typeof content === "string" ? content : "",
                threadId,
                tool: false,
                userId: OWNER,
                ...extra,
            }),
    );

const imageUrl = (fileId: string) => `https://files.example.com/${fileId}.png`;

const imageContent = (fileIds: string[], text: string | undefined = TEXT) => [
    ...(text ? [{ text, type: "text" }] : []),
    ...fileIds.map((fileId) => {
        return { data: imageUrl(fileId), filename: `${fileId}.png`, mediaType: "image/png", type: "file" };
    }),
];

const prompt = async () => await addRow("user", 0, 0, "draw me a picture");

/** A reply of one row: its text and one image per file id. */
const addReply = async (fileIds: string[], stepOrder = 1, extra: Record<string, unknown> = {}) =>
    await addRow("assistant", 0, stepOrder, imageContent(fileIds), { fileIds, ...extra });

const partsOfPublicPage = async (): Promise<Part[]> =>
    (
        (await run(async (ctx) => await ctx.runQuery(readPublicThread, { publicAccessToken: TOKEN }))) as { messages: { parts: Part[]; role: string }[] }
    ).messages.flatMap((message) => (message.role === "assistant" ? message.parts : []));

const partsOfWithData = async (viewer: string): Promise<Part[]> =>
    (
        (await as(viewer).query(getThreadWithData as never, { threadId } as never)) as { messages: { page: { parts: Part[]; role: string }[] } }
    ).messages.page.flatMap((message) => (message.role === "assistant" ? message.parts : []));

const partsOfUiMessages = async (viewer: string): Promise<Part[]> =>
    (
        (await as(viewer).query(getThreadUIMessages as never, { paginationOpts: { cursor: null, numItems: 20 }, threadId } as never)) as {
            page: { parts: Part[]; role: string }[];
        }
    ).page.flatMap((message) => (message.role === "assistant" ? message.parts : []));

const readers: [string, () => Promise<Part[]>][] = [
    ["the public page", partsOfPublicPage],
    ["the redacted getThreadWithData", async () => await partsOfWithData(STRANGER)],
    ["the redacted getThreadUIMessages", async () => await partsOfUiMessages(STRANGER)],
];

const mediaPartsOf = (parts: Part[]) => parts.filter((part) => part.type === "file");
const mediaOf = (parts: Part[]) => mediaPartsOf(parts).map((part) => part.url);
const textsOf = (parts: Part[]) => parts.filter((part) => part.type === "text").map((part) => part.text);

describe.each(readers)("%s", (_name, read) => {
    it.each(["blocked", "pending", "checking", "failed"])("shows no media of a reply whose file is %s, and keeps its text", async (status) => {
        await prompt();
        await addReply([await addFile(status)]);

        const parts = await read();

        expect(mediaOf(parts)).toEqual([]);
        expect(textsOf(parts)).toEqual([TEXT]);
    });

    it("shows no media of a reply whose file has no row, and keeps its text", async () => {
        await prompt();

        const fileId = await addFile("safe");

        await addReply([fileId]);
        await run(async (ctx) => await ctx.db.delete("chatFiles", fileId));

        const parts = await read();

        expect(mediaOf(parts)).toEqual([]);
        expect(textsOf(parts)).toEqual([TEXT]);
    });

    it.each(["safe", undefined])("keeps the media of a reply whose file is %s", async (status) => {
        await prompt();

        const fileId = await addFile(status);

        await addReply([fileId]);

        expect(mediaOf(await read())).toEqual([imageUrl(fileId)]);
    });

    it("keeps every cleared image of a page whose files outnumber one read page", async () => {
        await prompt();

        const shown: string[] = [];

        for (let row = 1; row <= 5; row += 1) {
            const fileIds: string[] = [];

            for (let file = 0; file < 7; file += 1) {
                fileIds.push(await addFile("safe"));
            }

            shown.push(...fileIds.map((fileId) => imageUrl(fileId)));
            await addRow("assistant", 0, row, imageContent(fileIds, `Pictures ${String(row)}`), { fileIds });
        }

        expect(mediaOf(await read())).toEqual(shown);
    });

    it("shows no media of a reply when any of its files is held", async () => {
        await prompt();
        await addReply([await addFile("safe"), await addFile("blocked")]);

        const parts = await read();

        expect(mediaOf(parts)).toEqual([]);
        expect(textsOf(parts)).toEqual([TEXT]);
    });

    it("shows no media of a merged reply whose SECOND row holds the held file", async () => {
        await prompt();
        await addReply([await addFile("safe")], 1);
        await addRow("assistant", 0, 2, imageContent([], "And another one"), { fileIds: [await addFile("blocked")] });

        const parts = await read();

        expect(mediaOf(parts)).toEqual([]);
        expect(textsOf(parts)).toEqual([TEXT, "And another one"]);
    });
});

// The readers that list a branched thread along its active path.
describe.each([readers[0]!, readers[2]!])("%s in a branched thread", (_name, read) => {
    it("judges the reply on the active path, not the one the owner left", async () => {
        const first = await prompt();
        const heldKept = await addFile("blocked");
        const safeLeft = await addFile("safe");
        const kept = await addReply([heldKept], 1);

        // The reply the owner left sits beside the kept one under the same prompt; it never reaches a reader.
        await addReply([safeLeft], 2, { parentMessageId: first });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: kept }));

        const parts = await read();

        expect(mediaOf(parts)).toEqual([]);
        expect(textsOf(parts)).toEqual([TEXT]);
    });

    it("keeps the media of the active path when only the reply the owner left is held", async () => {
        const first = await prompt();
        const safeKept = await addFile("safe");
        const kept = await addReply([safeKept], 1);

        await addReply([await addFile("blocked")], 2, { parentMessageId: first });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: kept }));

        const parts = await read();

        expect(mediaOf(parts)).toEqual([imageUrl(safeKept)]);
        expect(textsOf(parts)).toEqual([TEXT]);
    });
});

describe("the owner's own view", () => {
    it.each([
        ["getThreadUIMessages", partsOfUiMessages],
        ["getThreadWithData", partsOfWithData],
    ])("%s still returns every image, held or not", async (_name, read) => {
        await prompt();

        const held = await addFile("blocked");
        const scanning = await addFile("checking");
        const safe = await addFile("safe");

        await addReply([held, scanning, safe]);

        expect(mediaOf(await read(OWNER))).toEqual([imageUrl(held), imageUrl(scanning), imageUrl(safe)]);
    });

    it("marks each image of a merged reply with the verdict of its own file, across rows", async () => {
        await prompt();

        const safe = await addFile("safe");
        const held = await addFile("blocked");
        const unjudged = await addFile();

        await addReply([safe], 1);
        await addRow("assistant", 0, 2, imageContent([held, unjudged], "More"), { fileIds: [held, unjudged] });

        const media = mediaPartsOf(await partsOfUiMessages(OWNER));

        expect(media.map((part) => [part.url, part.nsfwStatus])).toEqual([
            [imageUrl(safe), "safe"],
            [imageUrl(held), "blocked"],
            [imageUrl(unjudged), undefined],
        ]);
    });
});

describe("what a reader costs the `chatFiles` table", () => {
    const seedReplies = async () => {
        await prompt();

        for (let index = 0; index < 4; index += 1) {
            await addRow("assistant", index, 1, imageContent([], `Picture ${String(index)}`), {
                fileIds: [await addFile(index === 2 ? "blocked" : "safe"), await addFile("safe")],
            });
        }

        await warmGlobalDb(harness);
    };

    it.each([
        ["the public page", async () => await partsOfPublicPage()],
        ["the redacted getThreadWithData", async () => await partsOfWithData(STRANGER)],
        ["the redacted getThreadUIMessages", async () => await partsOfUiMessages(STRANGER)],
        ["the owner's getThreadUIMessages", async () => await partsOfUiMessages(OWNER)],
    ])("%s reads the page's chat files in one statement", async (_name, read) => {
        await seedReplies();

        const { cost } = await measureDb(read);

        expect(cost.byTable.chatFiles).toBe(1);
    });
});

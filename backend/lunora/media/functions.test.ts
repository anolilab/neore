import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { api } from "../_generated/api";
import schema from "../schema";
import { imageItemSchema, listUserImages, MEDIA_MAX_PAGE_SIZE, paginationOptionsSchema, parseDataUrlMime, scopeSchema, sourceSchema } from "./functions";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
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

describe("media API exports", () => {
    // Ported from the earlier api. Two things changed and both are load-bearing:
    // the namespace is FLATTENED (`media_functions`, not `media.functions`), and
    // a reference is a plain object `{ __lunoraRef: "<module>:<fn>" }` rather than
    // the earlier leaf carrying a `Symbol(functionName)`. There is no `type` field —
    // the kind lives in the generated TYPE, not the runtime value — so the
    // "registers as a query" assertion is gone rather than faked.
    it("exposes listUserImages on the generated api", () => {
        const reference = api.media.functions.listUserImages as unknown as { __lunoraRef?: string };

        expect(reference).toBeDefined();
        expect(reference.__lunoraRef).toBe("media_functions:listUserImages");
    });
});

describe("scopeSchema", () => {
    it("accepts 'thread' and 'all'", () => {
        expect(scopeSchema.parse("thread")).toBe("thread");
        expect(scopeSchema.parse("all")).toBe("all");
    });

    it("rejects unknown scopes", () => {
        expect(() => scopeSchema.parse("project" as never)).toThrow();
        expect(() => scopeSchema.parse("" as never)).toThrow();
    });
});

describe("sourceSchema", () => {
    it("accepts the three known sources", () => {
        for (const value of ["uploaded", "generated", "document"] as const) {
            expect(sourceSchema.parse(value)).toBe(value);
        }
    });

    it("rejects unknown sources", () => {
        expect(() => sourceSchema.parse("workflow" as never)).toThrow();
    });
});

describe("paginationOptionsSchema", () => {
    it("accepts a valid page request", () => {
        const parsed = paginationOptionsSchema.parse({ cursor: null, numItems: 20 });

        expect(parsed).toEqual({ cursor: null, numItems: 20 });
    });

    it("accepts a string cursor", () => {
        const parsed = paginationOptionsSchema.parse({ cursor: "abc123", numItems: 1 });

        expect(parsed.cursor).toBe("abc123");
    });

    it("rejects numItems below 1", () => {
        expect(() => paginationOptionsSchema.parse({ cursor: null, numItems: 0 })).toThrow();
        expect(() => paginationOptionsSchema.parse({ cursor: null, numItems: -5 })).toThrow();
    });

    it(`rejects numItems above MEDIA_MAX_PAGE_SIZE (${MEDIA_MAX_PAGE_SIZE})`, () => {
        expect(() => paginationOptionsSchema.parse({ cursor: null, numItems: MEDIA_MAX_PAGE_SIZE + 1 })).toThrow();
    });

    it("rejects non-integer numItems", () => {
        expect(() => paginationOptionsSchema.parse({ cursor: null, numItems: 3.5 })).toThrow();
    });

    /**
     * Behaviour change, recorded deliberately: this schema was `z.object(…).strict()`
     * and REJECTED an unknown key. Lunora's `v.object` has no strict mode — it
     * STRIPS instead, and a `.check()` cannot restore the old behaviour because the
     * predicate receives the already-stripped value.
     *
     * Safe here: the handler reads `cursor` and `numItems` off the parsed result by
     * name and passes nothing else through, so an extra key never reached anything.
     * Pinned as a test so the difference is a decision rather than a surprise.
     */
    it("strips unknown extra fields rather than rejecting them", () => {
        expect(paginationOptionsSchema.parse({ cursor: null, endCursor: "x", numItems: 5 } as never)).toStrictEqual({ cursor: null, numItems: 5 });
    });

    it("requires both cursor and numItems", () => {
        expect(() => paginationOptionsSchema.parse({ numItems: 5 } as never)).toThrow();
        expect(() => paginationOptionsSchema.parse({ cursor: null } as never)).toThrow();
    });
});

describe("imageItemSchema", () => {
    const validItem = {
        createdAt: 1_700_000_000_000,
        id: "file:abc123",
        mimeType: "image/png",
        source: "uploaded" as const,
        threadId: "thread_xyz",
        threadTitle: "My Thread",
        thumbnailUrl: "https://r2.example/img.png",
        url: "https://r2.example/img.png",
    };

    it("accepts a complete vault-image item", () => {
        expect(imageItemSchema.parse(validItem)).toEqual(validItem);
    });

    it("allows null threadId / threadTitle / thumbnailUrl", () => {
        const orphan = { ...validItem, threadId: null, threadTitle: null, thumbnailUrl: null };

        expect(imageItemSchema.parse(orphan)).toEqual(orphan);
    });

    it("requires url to be a string", () => {
        const bad = { ...validItem, url: null as unknown as string };

        expect(() => imageItemSchema.parse(bad)).toThrow();
    });

    it("requires createdAt to be a number", () => {
        const bad = { ...validItem, createdAt: "yesterday" as unknown as number };

        expect(() => imageItemSchema.parse(bad)).toThrow();
    });

    it("rejects unknown source values", () => {
        const bad = { ...validItem, source: "imported" as never };

        expect(() => imageItemSchema.parse(bad)).toThrow();
    });
});

describe("MEDIA_MAX_PAGE_SIZE", () => {
    it("is a positive integer", () => {
        expect(Number.isSafeInteger(MEDIA_MAX_PAGE_SIZE)).toBe(true);
        expect(MEDIA_MAX_PAGE_SIZE).toBeGreaterThan(0);
    });

    it("is at least 10 (sane lower bound for picker grid)", () => {
        expect(MEDIA_MAX_PAGE_SIZE).toBeGreaterThanOrEqual(10);
    });
});

describe("parseDataUrlMime", () => {
    it("extracts the mime from a standard base64 data URL", () => {
        expect(parseDataUrlMime("data:image/png;base64,iVBORw0KG...")).toBe("image/png");
        expect(parseDataUrlMime("data:image/jpeg;base64,/9j/4A...")).toBe("image/jpeg");
        expect(parseDataUrlMime("data:image/webp;base64,UklGR...")).toBe("image/webp");
    });

    it("extracts the mime from a comma-only data URL (no charset/base64 flag)", () => {
        expect(parseDataUrlMime("data:image/svg+xml,<svg/>")).toBe("image/svg+xml");
        expect(parseDataUrlMime("data:image/png,raw")).toBe("image/png");
    });

    it("falls back to image/png for non-data URLs", () => {
        expect(parseDataUrlMime("https://r2.example/foo.png")).toBe("image/png");
        expect(parseDataUrlMime("https://r2.example/foo.jpg")).toBe("image/png");
        expect(parseDataUrlMime("/local/path.png")).toBe("image/png");
    });

    it("falls back when the data URL is malformed (no delimiter)", () => {
        expect(parseDataUrlMime("data:image/png")).toBe("image/png");
        expect(parseDataUrlMime("data:")).toBe("image/png");
    });

    it("falls back when the mime slice would be empty", () => {
        expect(parseDataUrlMime("data:,payload")).toBe("image/png");
        expect(parseDataUrlMime("data:;base64,x")).toBe("image/png");
    });

    it("picks the earliest delimiter when both ';' and ',' are present", () => {
        // semicolon before comma — usual case
        expect(parseDataUrlMime("data:image/png;base64,xxx")).toBe("image/png");
        // semicolons inside the payload after a comma must NOT be treated as a delimiter
        expect(parseDataUrlMime("data:image/svg+xml,<svg;foo />")).toBe("image/svg+xml");
    });
});

describe("listUserImages thread titles", () => {
    const OWNER = "user-owner";
    const OTHER = "user-other";
    const VAULT_IMAGES = 60;
    const DOCUMENT_IMAGES = 240;
    const PAGE = { cursor: null, numItems: 60 };

    const list = async (harness: ReturnType<typeof lunoraTest>) =>
        (await harness.withIdentity({ userId: OWNER }).query(listUserImages as never, { paginationOpts: PAGE, scope: "all" } as never)) as {
            items: { id: string; threadId: string | null; threadTitle: string | null }[];
        };

    it("reads the titles of more threads than one batch holds in one statement per batch", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const titles = new Map<string, string>();

            await harness.run(async (context: any) => {
                for (let index = 0; index < VAULT_IMAGES; index += 1) {
                    const threadId = await context.db.insert("threads", { status: "active", title: `file-chat-${String(index)}`, userId: OWNER });

                    titles.set(threadId, `file-chat-${String(index)}`);
                    await context.db.insert("files", {
                        chatId: threadId,
                        name: `f${String(index)}.png`,
                        size: 1,
                        type: "image/png",
                        url: `https://files.example/${String(index)}`,
                        userId: OWNER,
                    });
                }

                for (let index = 0; index < DOCUMENT_IMAGES; index += 1) {
                    const threadId = await context.db.insert("threads", { status: "active", title: `doc-chat-${String(index)}`, userId: OWNER });

                    titles.set(threadId, `doc-chat-${String(index)}`);
                    await context.db.insert("documents", {
                        content: `data:image/png;base64,${String(index)}`,
                        kind: "image",
                        threadId,
                        title: "d",
                        userId: OWNER,
                        version: 1,
                    });
                }
            });

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(async () => await list(harness));

            // The 60 newest items are the newest documents, whose threads come after the 60 file threads in the id list: they straddle the
            // first and second batch of 90 ids. The threads of the later batches are covered by the statement count.
            expect(result.items).toHaveLength(60);
            expect(result.items.every((item) => item.id.startsWith("doc:"))).toBe(true);

            for (const item of result.items) {
                expect(item.threadTitle).toBe(titles.get(item.threadId!));
            }

            // 300 distinct threads: 4 runs of at most 90 ids, one read each, and no per-id lookup.
            expect(cost.byTable).toEqual({ documents: 1, files: 1, threads: 4 });
            expect(cost.statements).toBe(6);
            expect(cost.rowsRead).toBe(600);
        } finally {
            harness.close();
        }
    });

    it("gives no title to a thread that is gone, untitled, someone else's or malformed", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await harness.run(async (context: any) => {
                const titled = await context.db.insert("threads", { status: "active", title: "kept", userId: OWNER });
                const empty = await context.db.insert("threads", { status: "active", title: "", userId: OWNER });
                const untitled = await context.db.insert("threads", { status: "active", userId: OWNER });
                const gone = await context.db.insert("threads", { status: "active", title: "gone", userId: OWNER });
                const foreign = await context.db.insert("threads", { status: "active", title: "theirs", userId: OTHER });

                await context.db.delete("threads", gone);

                const file = async (name: string, chatId?: string) =>
                    await context.db.insert("files", {
                        ...(chatId !== undefined && { chatId }),
                        name,
                        size: 1,
                        type: "image/png",
                        url: `https://files.example/${name}`,
                        userId: OWNER,
                    });

                await file("titled", titled);
                await file("empty", empty);
                await file("untitled", untitled);
                await file("gone", gone);
                await file("foreign", foreign);
                await file("malformed", "not-a-thread-id");
                await file("none");

                return { empty, foreign, gone, titled, untitled };
            });

            const { items } = await list(harness);

            expect(items).toHaveLength(7);

            const titleOf = (threadId: string | null) => items.find((item) => item.threadId === threadId)?.threadTitle;

            expect(titleOf(ids.titled)).toBe("kept");
            expect(titleOf(ids.empty)).toBe("");
            expect(titleOf(ids.untitled)).toBeNull();
            expect(titleOf(ids.gone)).toBeNull();
            expect(titleOf(ids.foreign)).toBeNull();
            expect(titleOf("not-a-thread-id")).toBeNull();
            expect(titleOf(null)).toBeNull();
        } finally {
            harness.close();
        }
    });

    it("reads no thread when no image names one", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("files", { name: "a.png", size: 1, type: "image/png", url: "https://files.example/a", userId: OWNER });
            });
            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(async () => await list(harness));

            expect(result.items).toHaveLength(1);
            expect(cost.byTable["threads"] ?? 0).toBe(0);
        } finally {
            harness.close();
        }
    });
});

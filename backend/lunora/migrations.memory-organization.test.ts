import { describe, expect, it } from "vitest";

import { backfillMemoryOrganization } from "./migrations";

type Row = Record<string, unknown>;

const STORED_ID = /^[\w-]{1,64}$/u;

/** The runner's context, with the threads a row may name. */
const upWith =
    (threads: Record<string, Row | null>) =>
    async (document: Row): Promise<Row | undefined> =>
        await (
            backfillMemoryOrganization.up as unknown as (
                document: Row,
                context: { db: { get: (table: string, id: string) => Promise<Row | null> } },
            ) => Promise<Row | undefined>
        )(document, {
            db: {
                get: async (table, id) => {
                    expect(table).toBe("threads");

                    // As the runner's reader answers an id that is none: it throws, which fails the shard's whole run.
                    if (!STORED_ID.test(id)) {
                        throw new Error("malformed id");
                    }

                    return threads[id] ?? null;
                },
            },
        });

const organizationOf = async (run: Promise<Row | undefined>): Promise<unknown> => {
    const row = await run;

    return row?.organizationId;
};

const memory = (extra: Row = {}): Row => {
    return { _creationTime: 100, _id: "m1", memory: "leads the Acme merger", type: "context", userId: "u1", ...extra };
};

describe("backfillMemoryOrganization", () => {
    const up = upWith({
        capped: { capOrganizationId: "org-b" },
        filed: { organizationId: "org-a" },
        personal: {},
    });

    it("places a row by the chat it was learned in", async () => {
        const row = memory({ threadId: "filed" });

        expect(await up(row)).toStrictEqual({ ...row, organizationId: "org-a" });
        expect(await organizationOf(up(memory({ threadId: "capped" })))).toBe("org-b");
    });

    it("places a row with no chat of its own by the chat of its quote", async () => {
        expect(await organizationOf(up(memory({ evidence: { at: 1, quote: "words", threadId: "filed" } })))).toBe("org-a");
    });

    it("leaves a row it cannot place as the person's own: no chat, a gone chat, a chat in no organization", async () => {
        expect(await up(memory())).toBeUndefined();
        expect(await up(memory({ threadId: "purged" }))).toBeUndefined();
        expect(await up(memory({ threadId: "personal" }))).toBeUndefined();
    });

    it("skips a malformed chat id instead of failing the run, and falls back to the chat of the quote", async () => {
        expect(await up(memory({ threadId: "x/../y" }))).toBeUndefined();
        expect(await up(memory({ threadId: "a".repeat(80) }))).toBeUndefined();
        expect(await organizationOf(up(memory({ evidence: { at: 1, quote: "words", threadId: "filed" }, threadId: "not an id!" })))).toBe("org-a");
        expect(await up(memory({ evidence: { at: 1, quote: "words", threadId: 42 }, threadId: 7 }))).toBeUndefined();
    });

    it("is idempotent: a row that names its organization is skipped, whatever its chat says", async () => {
        expect(await up(memory({ organizationId: "org-z", threadId: "filed" }))).toBeUndefined();
    });
});

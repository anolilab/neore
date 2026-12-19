/**
 * The rows the model of a run reads. In a shared thread another person's masked row reads the label, never an opaque placeholder the
 * model cannot read and could echo back; the run's own person's rows stay as stored (their own mask carries those placeholders), and a
 * private thread's rows (no `maskOwner`) are not touched. No terms are read, so a collaborator's terms living on another shard changes
 * nothing here.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../schema");
const { labelOthersRows } = await import("../chat/sensitive-terms-store");
const { listMessagesByThreadIdAdmitted, listMessagesByThreadIdInternal } = await import("./messages");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const LABEL = "[sensitive term]";
const OWNER_PLACEHOLDER = "⟦N0a1b2c3d⟧";
const COLLABORATOR_PLACEHOLDER = "⟦N4e5f6a7b⟧";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = (await harness.run((async (ctx: any) => {
        const id = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

        await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId: id, userId: COLLABORATOR });

        const row = async (order: number, text: string, maskOwner?: string) =>
            await ctx.db.insert("messages", {
                ...(maskOwner !== undefined && { maskOwner }),
                message: { content: text, role: "user" },
                order,
                status: "success",
                stepOrder: 0,
                text,
                threadId: id,
                tool: false,
                userId: maskOwner ?? OWNER,
            });

        await row(0, `owner wrote ${OWNER_PLACEHOLDER}`, OWNER);
        await row(1, `collaborator wrote ${COLLABORATOR_PLACEHOLDER}`, COLLABORATOR);
        await row(2, "plain row from before masking");

        return id;
    }) as never)) as string;
});

afterEach(() => {
    harness.close();
});

const texts = (page: { text?: string }[]) => page.map((row) => row.text);
const read = async (reference: unknown, extra: Record<string, unknown>) => {
    const result = (await harness.run(
        (async (ctx: any) => await ctx.runQuery(reference, { order: "asc", paginationOpts: { cursor: null, numItems: 10 }, threadId, ...extra })) as never,
    )) as { page: { message?: { content?: string }; text?: string }[] };

    return result.page;
};

describe("the rows a run's model reads in a shared thread", () => {
    it.each([
        ["the admitted read", listMessagesByThreadIdAdmitted],
        ["the unlocked read", listMessagesByThreadIdInternal],
    ])("%s labels another person's masked row, keeps the run's own as stored and leaves a row with no mask alone", async (_name, reference) => {
        const page = await read(reference, { forRunOf: OWNER });

        expect(texts(page)).toStrictEqual([`owner wrote ${OWNER_PLACEHOLDER}`, `collaborator wrote ${LABEL}`, "plain row from before masking"]);
        expect(page[1]!.message!.content).toBe(`collaborator wrote ${LABEL}`);
    });

    it("labels the owner's rows for a collaborator's run, naming no owner id", async () => {
        const page = await read(listMessagesByThreadIdInternal, { forRunOf: COLLABORATOR });

        expect(texts(page)).toStrictEqual([`owner wrote ${LABEL}`, `collaborator wrote ${COLLABORATOR_PLACEHOLDER}`, "plain row from before masking"]);
        expect(JSON.stringify(page)).not.toContain("0a1b2c3d");
    });

    it("returns every row as stored when no run person is named", async () => {
        const page = await read(listMessagesByThreadIdInternal, {});

        expect(texts(page)).toStrictEqual([
            `owner wrote ${OWNER_PLACEHOLDER}`,
            `collaborator wrote ${COLLABORATOR_PLACEHOLDER}`,
            "plain row from before masking",
        ]);
    });
});

describe(labelOthersRows, () => {
    it("reads every masked row as the label for a run with no person", () => {
        const [row] = labelOthersRows([{ maskOwner: OWNER, text: `x ${OWNER_PLACEHOLDER}` }], undefined);

        expect(row!.text).toBe(`x ${LABEL}`);
    });
});

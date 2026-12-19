/**
 * A shared group chat holds rows its members wrote masked with their own terms. The speakers read the history through
 * `getGroupHistory`: another member's masked row reads the label, the owner's own stays as stored (their mask carries it).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../../schema");
const { getGroupHistory } = await import("./functions");

const OWNER = "owner";
const COLLABORATOR = "collaborator";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("getGroupHistory", () => {
    it("labels another member's masked row and keeps the owner's own as stored", async () => {
        const threadId = (await harness.run((async (ctx: any) => {
            const id = await ctx.db.insert("threads", { status: "active", title: "G", userId: OWNER });
            const row = async (order: number, text: string, maskOwner: string) =>
                await ctx.db.insert("messages", {
                    maskOwner,
                    message: { content: text, role: "user" },
                    order,
                    status: "success",
                    stepOrder: 0,
                    text,
                    threadId: id,
                    tool: false,
                    userId: maskOwner,
                });

            await row(0, "owner asked about ⟦N0a1b2c3d⟧", OWNER);
            await row(1, "collaborator asked about ⟦N4e5f6a7b⟧", COLLABORATOR);

            return id;
        }) as never)) as string;
        const history = (await harness.run((async (ctx: any) => await ctx.runQuery(getGroupHistory, { threadId, userId: OWNER })) as never)) as {
            text: string;
        }[];

        expect(history.map((row) => row.text)).toStrictEqual(["owner asked about ⟦N0a1b2c3d⟧", "collaborator asked about [sensitive term]"]);
    });
});

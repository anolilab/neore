import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { collectAllCodingAgentRuns } from "./export-pages";
import { collectCodingAgentRunsForExport, EXPORT_RUNS_PAGE } from "./gdpr";

const USER = "user-a";
const SHA = "a".repeat(40);

describe("coding-agent runs in the data export", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    /** Every page, walked the way the export workflow walks them. */
    const exported = async (userId: string, onPage?: () => void): Promise<any[]> =>
        (await collectAllCodingAgentRuns(async (cursor) => {
            onPage?.();

            return await harness.run(async (ctx: any) => await ctx.runQuery(collectCodingAgentRunsForExport, { cursor, userId }));
        })) as any[];

    it("returns every run over every page, so an unanswered approval request on the last page is not left out", async () => {
        const total = 530;

        await harness.run(async (ctx: any) => {
            for (let index = 0; index < total; index += 1) {
                await ctx.db.insert("codingAgentRuns", {
                    agent: "codex",
                    createdAt: index + 1,
                    log: "",
                    openPr: false,
                    prompt: `run ${String(index)}`,
                    repoUrl: "https://github.com/Acme/App",
                    sandboxId: "sbx-secret",
                    // The oldest run, which the newest-500 export used to cut off, holds the unanswered request.
                    ...(index === 0 && { setupApprovalSha: SHA }),
                    status: "succeeded",
                    updatedAt: index + 1,
                    userId: USER,
                });
            }

            await ctx.db.insert("codingAgentRuns", {
                agent: "codex",
                createdAt: 1,
                log: "",
                openPr: false,
                prompt: "someone else's",
                repoUrl: "https://github.com/Acme/App",
                status: "succeeded",
                updatedAt: 1,
                userId: "user-b",
            });
        });

        let pages = 0;
        const runs = await exported(USER, () => {
            pages += 1;
        });

        expect(runs).toHaveLength(total);
        expect(pages).toBe(Math.ceil(total / EXPORT_RUNS_PAGE) + (total % EXPORT_RUNS_PAGE === 0 ? 1 : 0));
        expect(new Set(runs.map((run) => run._id)).size).toBe(total);
        expect(runs.find((run) => run.setupApprovalSha === SHA)?.prompt).toBe("run 0");
        // The infrastructure handle stays out, and so does another account's run.
        expect(JSON.stringify(runs)).not.toContain("sbx-secret");
        expect(runs.every((run) => run.userId === USER)).toBe(true);
    });

    it("reads a result recorded before paging existed as the only page", async () => {
        const runs = await collectAllCodingAgentRuns(async () => [{ _id: "old-run" }]);

        expect(runs).toEqual([{ _id: "old-run" }]);
    });
});

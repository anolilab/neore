/** The export's status says whether the removed-hosts file exists, so the privacy page can offer its link. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      id: context.auth.userId,
                      impersonatedBy: null,
                      isAdmin: false,
                      plan: null,
                      role: null,
                      userId: context.auth.userId,
                  }
                : null,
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

const { getExportStatus, getGdprStatus, updateRequestProgress } = await import("./functions");

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const seed = async (userId: string, fields: Record<string, unknown>): Promise<void> => {
    await harness.run(async (context: any) => {
        await context.db.insert("gdprRequests", { requestedAt: 1, requestType: "export", status: "completed", userEmail: "u@example.com", userId, ...fields });
    });
};

describe("the export status", () => {
    it("reports the removed-hosts file when the request has one, and not when it has none", async () => {
        await seed("with-file", { revocationsStorageId: "gdpr-exports/r-removed-callback-hosts.json", storageId: "gdpr-exports/r.json" });
        await seed("without-file", { storageId: "gdpr-exports/r2.json" });

        const withFile = harness.withIdentity({ userId: "with-file" } as never);
        const withoutFile = harness.withIdentity({ userId: "without-file" } as never);

        expect(await withFile.query(getExportStatus as never, {} as never)).toMatchObject({ hasFile: true, hasRevocationsFile: true });
        expect(await withoutFile.query(getExportStatus as never, {} as never)).toMatchObject({ hasFile: true, hasRevocationsFile: false });

        const overall = (await withFile.query(getGdprStatus as never, {} as never)) as { export: { hasRevocationsFile: boolean } };
        const overallWithout = (await withoutFile.query(getGdprStatus as never, {} as never)) as { export: { hasRevocationsFile: boolean } };

        expect(overall.export.hasRevocationsFile).toBe(true);
        expect(overallWithout.export.hasRevocationsFile).toBe(false);
    });
});

describe("the progress of a request in flight", () => {
    const progressOf = async (id: string): Promise<number | undefined> => {
        const row = await harness.run(async (context: any) => await context.db.gdprRequests.findFirst({ where: { _id: id } }));

        return row?.progress;
    };
    const write = async (id: string, fields: Record<string, unknown>) =>
        await harness.run(async (context: any) => await context.runMutation(updateRequestProgress, { requestId: id, ...fields }));

    it("does not fall when a successor run writes an earlier step's value again, and restarts after a failure", async () => {
        const id = (await harness.run(
            async (context: any) =>
                await context.db.insert("gdprRequests", {
                    progress: 60,
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "u@example.com",
                    userId: "u",
                }),
        )) as string;

        await write(id, { fromStatus: ["pending", "processing", "failed"], progress: 3, status: "processing" });
        expect(await progressOf(id)).toBe(60);

        await write(id, { progress: 75 });
        expect(await progressOf(id)).toBe(75);

        await write(id, { status: "failed" });
        await write(id, { fromStatus: ["failed"], progress: 3, status: "processing" });
        expect(await progressOf(id)).toBe(3);
    });
});

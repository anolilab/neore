/** Cancelling and withdrawing without an account: what is stored, who is written to, and when a row goes. */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import {
    administratorsOf,
    announceDeclaration,
    confirmDeclaration,
    declarationExpiresAt,
    declareContractEnd,
    MAX_DECLARATIONS_PER_ADDRESS,
    readAccountOf,
    readDeclaration,
    recordDeclaration,
    sweepExpiredDeclarations,
} from "./declarations";

const { env, jobs, mails } = vi.hoisted(() => {
    return {
        env: { ADMIN: "owner@ex.test, second@ex.test" },
        jobs: [] as { args: Record<string, unknown>; once: unknown }[],
        mails: [] as { declaration: Record<string, unknown>; locale: string; operatorNote?: string; to: string }[],
    };
});
const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../env", async (importOriginal) =>
    Object.defineProperties({ ...(await importOriginal<object>()) }, { ADMIN: { enumerable: true, get: () => env.ADMIN } }),
);
vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<object>()),
        enqueueJobAfterCommit: async (_ctx: unknown, _reference: unknown, args: Record<string, unknown>, { once }: { once: unknown }) => {
            jobs.push({ args, once });
        },
    };
});
vi.mock("../email/functions", () => {
    return {
        sendContractDeclaration: async (mail: (typeof mails)[number]) => {
            mails.push(mail);
        },
    };
});

registerModule(registry, "billing_declarations", {
    announceDeclaration,
    confirmDeclaration,
    readAccountOf,
    readDeclaration,
    recordDeclaration,
    sweepExpiredDeclarations,
});

const CANCEL = { contract: "Neore Pro", email: "Ada@Ex.test ", kind: "cancel", locale: "de-AT", name: " Ada\n Lovelace " } as const;

describe("contract declarations", () => {
    let t: ReturnType<typeof lunoraTest>;

    const declare = async (args: Record<string, unknown> = CANCEL) => (await t.action(declareContractEnd as never, args as never)) as { reference: string };
    const rows = async () =>
        await t.run(async (ctx: any) => {
            const { page } = await ctx.db.contractDeclarations.findMany({ limit: 100 });

            return page;
        });
    const runJob = async (job: unknown) => {
        await t.action(async (ctx: any) => await ctx.runAction(job, { declarationId: jobs[0]?.args["declarationId"] }));
    };

    beforeEach(() => {
        jobs.length = 0;
        mails.length = 0;
        env.ADMIN = "owner@ex.test, second@ex.test";
        t = lunoraTest(schema);
    });

    it("stores what a person without an account sent, and queues one confirmation and one notice", async () => {
        const { reference } = await declare();
        const [row] = await rows();

        expect(row).toMatchObject({ contract: "Neore Pro", email: "ada@ex.test", kind: "cancel", locale: "de", name: "Ada Lovelace", reference });
        expect(jobs).toHaveLength(2);
        expect(new Set(jobs.map(({ once }) => JSON.stringify(once))).size).toBe(2);
    });

    it("confirms to the sender in the language of the page, and tells every administrator what the account says", async () => {
        await t.run(async (ctx: any) => {
            await ctx.db.insert("user", {
                baseTier: "pro",
                createdAt: Date.now(),
                creemSubscriptionId: "sub_1",
                email: "ada@ex.test",
                emailVerified: true,
                name: "Ada",
                updatedAt: Date.now(),
            });
        });
        await declare({ ...CANCEL, locale: "fr" });
        await runJob(confirmDeclaration);
        await runJob(announceDeclaration);

        expect(mails.map(({ locale, to }) => [to, locale])).toStrictEqual([
            ["ada@ex.test", "fr"],
            ["owner@ex.test", "de"],
            ["second@ex.test", "de"],
        ]);
        // What we know about the address is for the administrator: the sender proved nothing.
        expect(mails[0]?.operatorNote).toBeUndefined();
        expect(mails[1]?.operatorNote).toContain("sub_1");
    });

    it("keeps the reason only for an important reason, and no end date for a withdrawal", async () => {
        await declare({ ...CANCEL, endDate: "2027-02-28", kind: "withdraw", reason: "x" });
        await declare({ ...CANCEL, endDate: "2027-02-28", kind: "terminate", reason: "It stopped working" });

        const [withdrawal, termination] = await rows();

        expect(withdrawal.endDate ?? undefined).toBeUndefined();
        expect(withdrawal.reason ?? undefined).toBeUndefined();
        expect(termination).toMatchObject({ endDate: "2027-02-28", reason: "It stopped working" });
    });

    it.each([
        ["no name", { name: "  " }],
        ["no contract", { contract: "" }],
        ["an address without a domain", { email: "ada" }],
        ["a day that does not exist", { endDate: "2027-02-30" }],
    ])("refuses %s", async (_what, change) => {
        await expect(declare({ ...CANCEL, ...change })).rejects.toThrow("Name, email address and contract are needed");
        expect(await rows()).toStrictEqual([]);
    });

    it("stops writing to one address after a few declarations in a day", async () => {
        for (let sent = 0; sent < MAX_DECLARATIONS_PER_ADDRESS; sent += 1) {
            await declare();
        }

        await expect(declare()).rejects.toThrow("Too many declarations");
        await declare({ ...CANCEL, email: "other@ex.test" });

        expect(await rows()).toHaveLength(MAX_DECLARATIONS_PER_ADDRESS + 1);
    });

    it("keeps a row for six calendar years after its own, then deletes it", async () => {
        const now = Date.now();
        const year = new Date(now).getUTCFullYear();

        await t.run(async (ctx: any) => {
            for (const [name, createdAt] of [
                ["due", Date.UTC(year - 7, 11, 31, 23)],
                ["kept", Date.UTC(year - 6, 0, 1)],
            ] as const) {
                await ctx.db.insert("contractDeclarations", { contract: "c", createdAt, email: "a@b.de", kind: "cancel", locale: "de", name, reference: name });
            }
        });
        await t.mutation(async (ctx: any) => await ctx.runMutation(sweepExpiredDeclarations, {}));

        const left = await rows();

        expect(left.map((row: { name: string }) => row.name)).toStrictEqual(["kept"]);
        expect(declarationExpiresAt(Date.UTC(2027, 5, 1))).toBe(Date.UTC(2034, 0, 1));
    });

    it("reads the administrators from a list with commas, and none from an empty one", () => {
        expect(administratorsOf("a@b.de, c@d.de,,x")).toStrictEqual(["a@b.de", "c@d.de"]);
        expect(administratorsOf("")).toStrictEqual([]);
    });
});

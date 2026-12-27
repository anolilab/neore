/**
 * The organization of an erased account: it goes when nobody and nothing else is its future, and stays, with a code and nothing more in the
 * log, when something is. The look is queued before the person's member rows go and leaves their own row out, so every case below starts from an organization with none.
 */
import type { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { harnessWithSqlite } from "../../../test/better-auth-dates";
import { jobsQueueMessages } from "../../../test/stubs/cloudflare-workers";
import { queueOrganizationErasure } from "../../auth/organization-erasure";
import { claimRow, putClaimResult } from "../../lib/claim-once";
import schema from "../../schema";
import { eraseOrganizationOfErasedMember, SUBSCRIPTION_LOOKS_MS } from "./organization-of-erased-member";

const { info, warn } = vi.hoisted(() => {
    return { info: vi.fn(), warn: vi.fn() };
});

vi.mock("../../lib/logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../lib/logger")>();

    return {
        ...original,
        logger: {
            ...original.logger,
            scope: () => {
                return { debug: () => undefined, error: () => undefined, info, warn };
            },
        },
    };
});

const ORG = "org-1";
const OTHER_ORG = "org-2";
const DAY_MS = 24 * 3_600_000;
const SELF = "gdpr_steps_organization_of_erased_member:eraseOrganizationOfErasedMember";

type Context = Record<string, any> & { db: Record<string, any> };

const { handler } = eraseOrganizationOfErasedMember as unknown as { handler: (context: object, args: object) => Promise<null> };

describe("the organization of an erased account", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let sqlite: ReturnType<typeof harnessWithSqlite>["sqlite"];

    const run = async <T>(callback: (ctx: Context) => Promise<T>): Promise<T> => await harness.run(callback as never);
    const step = async (
        args: { attempt?: number; erasedUserId?: string; late?: boolean; recheck?: boolean; step?: "delete" } = {},
        wrap?: (ctx: Context) => Context,
    ) => {
        await run(async (ctx) => await handler(wrap ? wrap(ctx) : ctx, { organizationId: ORG, ...args }));
    };
    /** The first step alone, as the queue delivers it. */
    const look = async (args: { attempt?: number; erasedUserId?: string; late?: boolean; recheck?: boolean } = {}) => {
        await step(args);
    };
    /** Both steps, as the queue delivers them: the second runs when the first has queued it. */
    const job = async (args: { attempt?: number; erasedUserId?: string; recheck?: boolean } = {}, wrap?: (ctx: Context) => Context) => {
        await step(args, wrap);

        const next = jobsQueueMessages.findIndex((message) => message.body.functionPath === SELF && message.body.args?.["step"] === "delete");

        const [message] = next === -1 ? [] : jobsQueueMessages.splice(next, 1);

        if (message?.body.args) {
            const { args: nextArgs } = message.body;

            await run(async (ctx) => await handler(wrap ? wrap(ctx) : ctx, nextArgs));
        }
    };
    const organizations = async () => {
        const { page } = await run(async (ctx) => await ctx.db.organization.findMany({ where: {} }));

        return page as Record<string, unknown>[];
    };
    const seed = async (table: string, row: Record<string, unknown>) => {
        await run(async (ctx) => {
            await ctx.db.insert(table, row);
        });
    };
    const seedOrganization = async (id: string, fields: Record<string, unknown> = {}) => {
        await run(async (ctx) => {
            await ctx.db.insert(
                "organization",
                { _id: id, billingEmail: "billing@acme.example", createdAt: 1000, name: `Name of ${id}`, ownerId: "user-gone", slug: id, ...fields },
                { allowExplicitId: true },
            );
        });
    };
    const invitation = async (status: string, expiresAt: number, organizationId = ORG) => {
        await seed("invitation", { email: `${status}@example.com`, expiresAt, inviterId: "user-gone", organizationId, status });
    };
    const subscriptionRow = (state: string, provider = "creem") => {
        return {
            cancelAtPeriodEnd: false,
            createdAt: 1,
            priceId: "price",
            provider,
            providerSubscriptionId: `sub-${state}`,
            quantity: 1,
            referenceId: ORG,
            state,
            updatedAt: 1,
        };
    };
    const subscription = async (state: string, provider = "creem") => {
        await seed("payment_subscriptions", subscriptionRow(state, provider));
    };
    /** What queueing the removal of an organization's rows queues, read once from the function itself. */
    const removalJobs = async (): Promise<string[]> => {
        jobsQueueMessages.length = 0;
        await queueOrganizationErasure("probe");

        const paths = jobsQueueMessages.map((message) => message.body.functionPath);

        jobsQueueMessages.length = 0;

        return paths;
    };
    const queuedPaths = () => jobsQueueMessages.map((message) => message.body.functionPath);

    beforeEach(() => {
        jobsQueueMessages.length = 0;
        info.mockClear();
        warn.mockClear();
        ({ harness, sqlite } = harnessWithSqlite(schema));
    });

    afterEach(() => {
        harness.close();
    });

    it("deletes the organization and queues everything that belongs to it, once, after the two late looks of the first step", async () => {
        const removal = await removalJobs();

        await seedOrganization(ORG);
        await seedOrganization(OTHER_ORG);
        await seed("member", { createdAt: 1, organizationId: OTHER_ORG, role: "owner", userId: "user-kept" });

        await job();

        const remaining = await organizations();

        expect(remaining.map((row) => row["_id"])).toStrictEqual([OTHER_ORG]);
        expect(queuedPaths()).toStrictEqual([SELF, SELF, ...removal]);
        expect(jobsQueueMessages.slice(0, 2)).toMatchObject([
            { body: { args: { late: true, organizationId: ORG } }, delaySeconds: 3600 },
            { body: { args: { late: true, organizationId: ORG } }, delaySeconds: 43_200 },
        ]);
        expect(jobsQueueMessages.slice(2).every((message) => message.body.args?.["organizationId"] === ORG || message.body.args?.["referenceId"] === ORG)).toBe(
            true,
        );
    });

    it("leaves what a former member filed under it, theirs and open to them", async () => {
        await seedOrganization(ORG);
        await seed("threads", { organizationId: ORG, status: "active", userId: "user-gone" });
        await seed("projects", { createdAt: 1, organizationId: ORG, title: "Plan", userId: "user-gone" });

        await job();

        expect(await organizations()).toHaveLength(0);

        const { projects, threads } = await run(async (ctx) => {
            const ownProjects = await ctx.db.projects.findMany({ where: { userId: "user-gone" } });
            const ownThreads = await ctx.db.threads.findMany({ where: { userId: "user-gone" } });

            return { projects: ownProjects.page, threads: ownThreads.page };
        });

        expect(threads).toMatchObject([{ organizationId: ORG, userId: "user-gone" }]);
        expect(projects).toMatchObject([{ organizationId: ORG, title: "Plan", userId: "user-gone" }]);
    });

    it("keeps it while somebody else is a member, and looks once more after half a day", async () => {
        await seedOrganization(ORG);
        await seed("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "user-kept" });

        await job();

        expect(await organizations()).toHaveLength(1);
        expect(jobsQueueMessages).toMatchObject([{ body: { args: { organizationId: ORG, recheck: true }, functionPath: SELF }, delaySeconds: 43_200 }]);
        expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "has_member", organizationId: ORG });

        jobsQueueMessages.length = 0;
        await look({ recheck: true });

        expect(jobsQueueMessages).toHaveLength(0);
    });

    it("erases an organization whose members have been erased together, once the second look finds neither", async () => {
        await seedOrganization(ORG);
        await seed("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "user-gone" });
        await seed("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "user-also-gone" });

        await job({ erasedUserId: "user-gone" });

        expect(await organizations()).toHaveLength(1);

        await run(async (ctx) => {
            const { page } = await ctx.db.member.findMany({ where: { organizationId: ORG } });

            for (const row of page) {
                await ctx.db.delete("member", row._id);
            }
        });
        jobsQueueMessages.length = 0;
        await job({ erasedUserId: "user-also-gone", recheck: true });

        expect(await organizations()).toHaveLength(0);
    });

    describe("an invitation", () => {
        it.each(["pending", "accepted"])(
            "that is %s and has not run out keeps it, and it is looked at again just after the invitation runs out",
            async (status) => {
                await seedOrganization(ORG);
                await invitation(status, Date.now() + 2 * 3_600_000);

                await job();

                expect(await organizations()).toHaveLength(1);
                expect(jobsQueueMessages).toMatchObject([
                    { body: { args: { attempt: 0, organizationId: ORG }, functionPath: SELF }, delaySeconds: expect.any(Number) },
                ]);

                const seconds = jobsQueueMessages[0]?.delaySeconds ?? 0;

                expect(seconds).toBeGreaterThan(2 * 3600);
                expect(seconds).toBeLessThanOrEqual(2 * 3600 + 62);
                expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "open_invitation", organizationId: ORG });
            },
        );

        it("that runs out in a week is looked at in half a day, and then again", async () => {
            await seedOrganization(ORG);
            await invitation("pending", Date.now() + 7 * DAY_MS);

            await job();

            expect(jobsQueueMessages[0]?.delaySeconds).toBe(43_200);
        });

        it.each(["canceled", "rejected"])("that is %s does not keep it", async (status) => {
            await seedOrganization(ORG);
            await invitation(status, Date.now() + DAY_MS);

            await job();

            expect(await organizations()).toHaveLength(0);
        });

        it("that has run out does not keep it, accepted or not", async () => {
            await seedOrganization(ORG);
            await invitation("pending", Date.now() - 1000);
            await invitation("accepted", Date.now() - 1000);

            await job();

            expect(await organizations()).toHaveLength(0);
        });
    });

    describe("somebody who may still join", () => {
        const scimPerson = async (fields: Record<string, unknown> = {}) => {
            await seed("scimUsers", {
                active: true,
                address: "someone@acme.example",
                createdAt: 1,
                domain: "acme.example",
                organizationId: ORG,
                updatedAt: 1,
                userName: "someone",
                userNameKey: "someone",
                ...fields,
            });
        };
        const domain = async (verified: boolean) => {
            await seed("organizationDomains", {
                createdAt: 1,
                domain: "acme.example",
                organizationId: ORG,
                token: "t",
                ...(verified && { verifiedAt: 1, verifiedDomain: "acme.example" }),
            });
        };
        const rules = async (domainJoin: boolean) => {
            await seed("organizationSecurity", { domainJoin, organizationId: ORG, revision: 1, updatedAt: 1 });
        };

        it("an active person of its directory keeps it, with no look later", async () => {
            await seedOrganization(ORG);
            await scimPerson();

            await job();

            expect(await organizations()).toHaveLength(1);
            expect(jobsQueueMessages).toHaveLength(0);
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "pending_joiner", organizationId: ORG });
        });

        it("a connected directory keeps it, with no person in it yet", async () => {
            await seedOrganization(ORG);
            await seed("scimTokens", { connectedAt: 1, createdAt: 1, organizationId: ORG, tokenHash: "hash" });

            await job();

            expect(await organizations()).toHaveLength(1);
            expect(jobsQueueMessages).toHaveLength(0);
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "pending_joiner", organizationId: ORG });
        });

        it("an open domain keeps it, with no look later", async () => {
            await seedOrganization(ORG);
            await domain(true);
            await rules(true);

            await job();

            expect(await organizations()).toHaveLength(1);
            expect(jobsQueueMessages).toHaveLength(0);
        });

        it.each([
            ["a person of its directory who is off", () => scimPerson({ active: false })],
            ["a person of its directory who was deleted", () => scimPerson({ deletedAt: 5 })],
            [
                "a domain that is open but was never proved",
                async () => {
                    await domain(false);
                    await rules(true);
                },
            ],
            [
                "a proved domain that is not open",
                async () => {
                    await domain(true);
                    await rules(false);
                },
            ],
        ])("%s does not keep it", async (_name, setUp) => {
            await seedOrganization(ORG);
            await setUp();

            await job();

            expect(await organizations()).toHaveLength(0);
        });
    });

    describe("a Team plan", () => {
        it.each(["active", "past_due", "paused", "trialing"])("that is %s keeps it, and it is looked at again after an hour", async (state) => {
            await seedOrganization(ORG);
            await subscription(state);

            await job();

            expect(await organizations()).toHaveLength(1);
            expect(jobsQueueMessages).toMatchObject([{ body: { args: { attempt: 1, organizationId: ORG }, functionPath: SELF }, delaySeconds: 3600 }]);
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "live_subscription", organizationId: ORG });
        });

        it("waits longer each time, five times in about two days, and then stops with a warning of the organization and the code", async () => {
            await seedOrganization(ORG);
            await subscription("active");

            const seconds: number[] = [];

            for (let attempt = 0; attempt < SUBSCRIPTION_LOOKS_MS.length; attempt += 1) {
                jobsQueueMessages.length = 0;
                await job({ attempt });
                seconds.push(jobsQueueMessages[0]?.delaySeconds ?? 0);
            }

            expect(seconds).toStrictEqual(SUBSCRIPTION_LOOKS_MS.map((ms) => ms / 1000));
            expect(SUBSCRIPTION_LOOKS_MS.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(1.5 * DAY_MS);
            expect(warn).not.toHaveBeenCalled();

            jobsQueueMessages.length = 0;
            await job({ attempt: SUBSCRIPTION_LOOKS_MS.length });

            expect(jobsQueueMessages).toHaveLength(0);
            expect(await organizations()).toHaveLength(1);
            expect(warn).toHaveBeenCalledOnce();
            expect(warn.mock.calls[0]?.[1]).toStrictEqual({ code: "live_subscription", organizationId: ORG });
        });

        it("that ended does not keep it", async () => {
            await seedOrganization(ORG);
            await subscription("canceled");

            await job();

            expect(await organizations()).toHaveLength(0);
        });

        it("of another provider keeps it as well: the question is whether something may still bill", async () => {
            await seedOrganization(ORG);
            await subscription("active", "other");

            await job();

            expect(await organizations()).toHaveLength(1);
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "live_subscription", organizationId: ORG });
        });
    });

    describe("the row", () => {
        it("is erased although better-auth wrote its date as text", async () => {
            await seedOrganization(ORG);
            sqlite.prepare('UPDATE "organization" SET "createdAt" = ? WHERE id = ?').run(new Date(1000).toISOString(), ORG);

            await job();

            expect(await organizations()).toHaveLength(0);
        });

        it("that holds a date that reads as no time stays where it is, and nothing is queued", async () => {
            await seedOrganization(ORG);
            sqlite.prepare('UPDATE "organization" SET "createdAt" = ? WHERE id = ?').run("not a time", ORG);

            await job();

            expect(await organizations()).toHaveLength(1);
            expect(jobsQueueMessages).toHaveLength(0);
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "unreadable_row", organizationId: ORG });
        });
    });

    describe("somebody who appears after the checks", () => {
        /** A context whose delete of the organization is followed by `then`: what a run that was not alone would see. */
        const afterDelete = (then: (ctx: Context) => Promise<void>) => (ctx: Context) => {
            const db = Object.create(ctx.db, {
                delete: {
                    value: async (table: string, id: string) => {
                        await ctx.db.delete(table, id);

                        if (table === "organization") {
                            await then(ctx);
                        }
                    },
                },
            });

            return { ...ctx, db };
        };

        it("who joins puts the row back as it was, with its id, and queues nothing", async () => {
            await seedOrganization(ORG);

            const [before] = await organizations();

            await job(
                {},
                afterDelete(async (ctx) => {
                    await ctx.db.insert("member", { createdAt: 2, organizationId: ORG, role: "member", userId: "user-late" });
                }),
            );

            const [after] = await organizations();

            expect(after).toStrictEqual(before);
            expect(queuedPaths()).toStrictEqual([SELF, SELF]);
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "joined_meanwhile", organizationId: ORG });
        });

        it("whose Team plan bills puts the row back too", async () => {
            await seedOrganization(ORG);

            await job(
                {},
                afterDelete(async (ctx) => {
                    await ctx.db.insert("payment_subscriptions", subscriptionRow("active"));
                }),
            );

            expect(await organizations()).toHaveLength(1);
            expect(queuedPaths()).toStrictEqual([SELF, SELF]);
        });

        it("who joins an organization better-auth wrote with a text date still finds it, with the date as a number", async () => {
            await seedOrganization(ORG);
            sqlite.prepare('UPDATE "organization" SET "createdAt" = ? WHERE id = ?').run(new Date(1000).toISOString(), ORG);

            await job(
                {},
                afterDelete(async (ctx) => {
                    await ctx.db.insert("member", { createdAt: 2, organizationId: ORG, role: "member", userId: "user-late" });
                }),
            );

            expect(await organizations()).toMatchObject([{ _id: ORG, createdAt: 1000, name: `Name of ${ORG}` }]);
        });
    });

    describe("the two steps", () => {
        const saved = async () => await run(async (ctx) => await claimRow(ctx as never, "organization-erase-row", ORG));

        it("the first saves the row and queues the second, and deletes nothing", async () => {
            await seedOrganization(ORG);

            const [before] = await organizations();

            await look();

            expect(await organizations()).toStrictEqual([before]);
            const kept = await saved();

            expect(JSON.parse(kept?.result ?? "null")).toStrictEqual(before);
            expect(jobsQueueMessages).toMatchObject([
                { body: { args: { late: true, organizationId: ORG }, functionPath: SELF }, delaySeconds: 3600 },
                { body: { args: { late: true, organizationId: ORG }, functionPath: SELF }, delaySeconds: 43_200 },
                { body: { args: { organizationId: ORG, step: "delete" }, functionPath: SELF } },
            ]);
        });

        it("the second, run for a row nobody saved, saves it first and queues itself again", async () => {
            await seedOrganization(ORG);

            await step({ step: "delete" });

            expect(await organizations()).toHaveLength(1);
            expect(await saved()).not.toBeNull();
            expect(jobsQueueMessages.filter((message) => message.body.args?.["step"] === "delete")).toHaveLength(1);
        });

        it("the second checks again: somebody who joined between the steps keeps the organization, and the saved row is let go", async () => {
            await seedOrganization(ORG);
            await look();
            await seed("member", { createdAt: 2, organizationId: ORG, role: "member", userId: "user-late" });
            jobsQueueMessages.length = 0;

            await step({ step: "delete" });

            expect(await organizations()).toHaveLength(1);
            expect(await saved()).toBeNull();
            expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "has_member", organizationId: ORG });
        });

        describe("a second step that fails all three deliveries", () => {
            /** Step 1 done, and step 2 failing at its second member read each time it is delivered. */
            const stoppedForGood = async () => {
                await seedOrganization(ORG);
                await look();
                jobsQueueMessages.length = 0;

                // The first delivery reads members before and after the delete and fails at the second read; a later one finds the row
                // gone and reads members once, so it fails at the first.
                const failing = (ctx: Context, failAt: number): Context => {
                    let reads = 0;
                    const member = {
                        findFirst: async (options: object) => {
                            reads += 1;

                            if (reads === failAt) {
                                throw new Error("the database is not reachable");
                            }

                            return await ctx.db.member.findFirst(options);
                        },
                    };

                    return { ...ctx, db: Object.create(ctx.db, { member: { value: member } }) };
                };

                for (let delivery = 0; delivery < 3; delivery += 1) {
                    await expect(step({ step: "delete" }, (ctx) => failing(ctx, delivery === 0 ? 2 : 1))).rejects.toThrow("not reachable");
                }
            };

            it("is finished by the late look: the removal is queued and the saved row let go", async () => {
                const removal = await removalJobs();

                await stoppedForGood();
                await look({ late: true });

                expect(await organizations()).toHaveLength(0);
                expect(queuedPaths()).toStrictEqual(removal);
                expect(await saved()).toBeNull();
            });

            it("is finished by the late look: the organization is given back to somebody who joined", async () => {
                await stoppedForGood();
                await seed("member", { createdAt: 2, organizationId: ORG, role: "member", userId: "user-late" });
                await look({ late: true });

                expect(await organizations()).toHaveLength(1);
                expect(await saved()).toBeNull();
                expect(jobsQueueMessages).toHaveLength(0);
            });
        });

        it("a late look starts no look of its own, whatever it finds", async () => {
            await seedOrganization(ORG);
            await seed("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "user-kept" });
            await look({ late: true });

            await invitation("pending", Date.now() + 3_600_000);
            await run(async (ctx) => {
                const { page } = await ctx.db.member.findMany({ where: { organizationId: ORG } });

                for (const row of page) {
                    await ctx.db.delete("member", row._id);
                }
            });
            await look({ late: true });

            await subscription("active");
            await look({ late: true });

            expect(jobsQueueMessages).toHaveLength(0);
            expect(await organizations()).toHaveLength(1);
        });

        it("a second step that stops at its second read leaves the saved row of the first, and the retry gives the organization back to somebody who joined", async () => {
            await seedOrganization(ORG);

            const [before] = await organizations();

            await look();
            jobsQueueMessages.length = 0;

            let reads = 0;
            const failing = (ctx: Context): Context => {
                const member = {
                    findFirst: async (options: object) => {
                        reads += 1;

                        if (reads === 2) {
                            throw new Error("the read timed out");
                        }

                        return await ctx.db.member.findFirst(options);
                    },
                };

                return { ...ctx, db: Object.create(ctx.db, { member: { value: member } }) };
            };

            await expect(step({ step: "delete" }, failing)).rejects.toThrow("the read timed out");

            // The first step committed the saved row before the delete, so it is there whatever the failed step's own writes became.
            expect(await saved()).not.toBeNull();

            await seed("member", { createdAt: 2, organizationId: ORG, role: "member", userId: "user-late" });
            jobsQueueMessages.length = 0;
            await step({ step: "delete" });

            expect(await organizations()).toStrictEqual([before]);
            expect(jobsQueueMessages.filter((message) => message.body.functionPath !== SELF)).toHaveLength(0);
        });
    });

    describe("the erased account's own member row", () => {
        it("does not keep it, whether or not its deletion has run yet", async () => {
            await seedOrganization(ORG);
            await seed("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: "user-gone" });

            await job({ erasedUserId: "user-gone" });

            expect(await organizations()).toHaveLength(0);
        });

        it("does not keep it with two rows of the account, and keeps it with a third of somebody else's", async () => {
            await seedOrganization(ORG);
            await seed("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: "user-gone" });
            await seed("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "user-gone" });
            await job({ erasedUserId: "user-gone" });

            expect(await organizations()).toHaveLength(0);
        });

        it("keeps it when somebody else is a member too", async () => {
            await seedOrganization(ORG);
            await seed("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: "user-gone" });
            await seed("member", { createdAt: 1, organizationId: ORG, role: "member", userId: "user-kept" });

            await job({ erasedUserId: "user-gone" });

            expect(await organizations()).toHaveLength(1);
        });
    });

    describe("a run that finds the row gone, or another run in the middle", () => {
        it("queues what belongs to the organization again, because the run that deleted it may have stopped before it did", async () => {
            const removal = await removalJobs();

            await job();

            expect(queuedPaths()).toStrictEqual(removal);
        });

        describe("after a run that stopped between its delete and its second read", () => {
            /** The state such a run leaves: the row deleted and kept in its saved record. */
            const stoppedAfterDelete = async () => {
                await seedOrganization(ORG);

                const [before] = await organizations();

                await run(async (ctx) => {
                    await ctx.db.delete("organization", before?.["_id"]);
                    await putClaimResult(ctx as never, "organization-erase-row", ORG, { claimedAt: Date.now(), result: JSON.stringify(before), ttlMs: DAY_MS });
                });

                return before;
            };

            it("puts the row back when somebody joined since, and queues nothing", async () => {
                const before = await stoppedAfterDelete();

                await seed("member", { createdAt: 2, organizationId: ORG, role: "member", userId: "user-late" });
                await job();

                expect(await organizations()).toStrictEqual([before]);
                expect(jobsQueueMessages).toHaveLength(0);
                expect(info).toHaveBeenCalledWith("Kept the organization of an erased account", { code: "joined_meanwhile", organizationId: ORG });
                expect(await run(async (ctx) => await claimRow(ctx as never, "organization-erase-row", ORG))).toBeNull();
            });

            it("queues the removal when nobody did, and lets go of the saved row", async () => {
                const removal = await removalJobs();

                await stoppedAfterDelete();
                await job();

                expect(await organizations()).toHaveLength(0);
                expect(queuedPaths()).toStrictEqual(removal);
                expect(await run(async (ctx) => await claimRow(ctx as never, "organization-erase-row", ORG))).toBeNull();
            });
        });
    });
});

/**
 * The sweep of organizations that have no member: it counts, per code, what the look of an erased account would do with each, until its own switch
 * is on; it asks the same verdict function the look asks, queues the look only for an organization that goes and still has no member when asked
 * again, never takes a member read that failed for "no member", and leaves what is younger than a week. The look itself asks the switch at both
 * its steps when it comes from the sweep, and finishes what is half done whatever the switch says.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { eraseOrganizationOfErasedMember, organizationVerdict, sweepLookOf } from "../gdpr/steps/organization-of-erased-member";
import schema from "../schema";
import { sweepOrganizationsWithoutMember } from "./organizations-without-member-sweep";

const { error, info, warn } = vi.hoisted(() => {
    return { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
});

vi.mock("../lib/logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/logger")>();

    return {
        ...original,
        logger: {
            ...original.logger,
            scope: () => {
                return { debug: () => undefined, error, info, warn };
            },
        },
    };
});

type Handler = { handler: (context: object, args: object) => Promise<null> };

const { handler: sweepHandler } = sweepOrganizationsWithoutMember as unknown as Handler;
const { handler: lookHandler } = eraseOrganizationOfErasedMember as unknown as Handler;

const DAY_MS = 24 * 3_600_000;
const LOOK = "gdpr_steps_organization_of_erased_member:eraseOrganizationOfErasedMember";

type Context = Record<string, any> & { db: Record<string, any> };

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    jobsQueueMessages.length = 0;
    info.mockClear();
    warn.mockClear();
    error.mockClear();
    vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "");
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
});

const run = async <T>(callback: (ctx: Context) => Promise<T>): Promise<T> => await harness.run(callback as never);

/** Every row is written now; the code runs `ageDays` days later, so a row is that old to it. */
const at = (ctx: Context, ageDays: number, scheduled: Record<string, any>[] = []): Context => {
    return {
        ...ctx,
        now: Date.now() + ageDays * DAY_MS,
        scheduler: {
            runAfter: async (_delay: number, _target: unknown, args: Record<string, any>) => {
                scheduled.push(args);
            },
        },
    };
};

const sweepAll = async (options: { ageDays?: number; wrap?: (ctx: Context) => Context } = {}): Promise<void> => {
    let queue: Record<string, any>[] = [{}];

    for (let guard = 0; queue.length > 0 && guard < 200; guard += 1) {
        const [first, ...rest] = queue;
        const scheduled: Record<string, any>[] = [];

        await run(async (ctx) => {
            const base = at(ctx, options.ageDays ?? 30, scheduled);

            await sweepHandler(options.wrap ? options.wrap(base) : base, first as object);
        });
        queue = [...rest, ...scheduled];
    }
};

const seedOrganization = async (id: string): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organization", { _id: id, billingEmail: "billing@acme.example", createdAt: 1000, name: id, slug: id }, { allowExplicitId: true });
    });
};

const seed = async (table: string, row: Record<string, unknown>): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert(table, row);
    });
};

const organizations = async (): Promise<string[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.organization.findMany({ where: {} });

        return page.map((row: { _id: string }) => row._id).toSorted((a: string, b: string) => a.localeCompare(b));
    });

const queuedLooks = () => jobsQueueMessages.filter((message) => message.body.functionPath === LOOK).map((message) => message.body.args as Record<string, any>);

const keepsLogged = () => info.mock.calls.map((call) => call[1] as Record<string, any>).find((data) => "keeps" in data);

/** A with a member, B nobody and nothing, C an open invitation, D a connected directory, F a plan that bills. */
const seedScenario = async (): Promise<void> => {
    for (const id of ["org-a", "org-b", "org-c", "org-d", "org-f"]) {
        await seedOrganization(id);
    }

    await seed("member", { createdAt: 1, organizationId: "org-a", role: "owner", userId: "user-a" });
    await seed("invitation", { email: "x@example.com", expiresAt: Date.now() + 40 * DAY_MS, inviterId: "user-a", organizationId: "org-c", status: "pending" });
    await seed("scimTokens", { connectedAt: 1, createdAt: 1, organizationId: "org-d", tokenHash: "hash" });
    await seed("payment_subscriptions", {
        cancelAtPeriodEnd: false,
        createdAt: 1,
        priceId: "price",
        provider: "creem",
        providerSubscriptionId: "sub",
        quantity: 1,
        referenceId: "org-f",
        state: "active",
        updatedAt: 1,
    });
};

describe("the sweep of organizations that have no member", () => {
    it("only counts while its switch is off: per code, what the look would do, and nothing is queued or deleted", async () => {
        await seedScenario();
        await sweepAll();

        expect(await organizations()).toStrictEqual(["org-a", "org-b", "org-c", "org-d", "org-f"]);
        expect(jobsQueueMessages).toHaveLength(0);
        expect(keepsLogged()).toMatchObject({
            keeps: { live_subscription: 1, open_invitation: 1, pending_joiner: 1 },
            switchOn: false,
            withoutMember: 4,
            wouldGo: 1,
        });
        expect(info).toHaveBeenCalledWith(
            "An orphan sweep counted a table",
            expect.objectContaining({ examined: 5, orphans: 1, table: "organizationsWithoutMember" }),
        );
    });

    it("leaves an organization younger than a week, however empty it is", async () => {
        await seedOrganization("org-new");
        await sweepAll({ ageDays: 3 });

        expect(keepsLogged()).toMatchObject({ withoutMember: 0, wouldGo: 0 });
    });

    it("is not the same as the look: it asks the look's own verdict, so the two cannot drift", async () => {
        await seedScenario();

        const verdicts = await run(async (ctx) => {
            const out: Record<string, string> = {};

            for (const id of ["org-b", "org-c", "org-d", "org-f"]) {
                const verdict = await organizationVerdict(at(ctx, 30) as never, sweepLookOf(id));

                out[id] = verdict.kind === "kept" ? `kept:${verdict.blocked.code}` : verdict.kind;
            }

            return out;
        });

        expect(verdicts).toStrictEqual({
            "org-b": "erase",
            "org-c": "kept:open_invitation",
            "org-d": "kept:pending_joiner",
            "org-f": "kept:live_subscription",
        });
    });

    describe("a member read that fails", () => {
        /** The page's own read of the members fails; every later one works, so only that read decides. */
        const unreadable = (ctx: Context): Context => {
            let reads = 0;
            const member = {
                findFirst: async (options: object) => {
                    reads += 1;

                    if (reads === 1) {
                        throw new Error("the database timed out");
                    }

                    return await ctx.db.member.findFirst(options);
                },
            };

            return { ...ctx, db: Object.create(ctx.db, { member: { value: member } }) };
        };

        it("is not 'no member': the organization is kept and counted as skipped, with the switch on", async () => {
            vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");
            await seedOrganization("org-b");
            await sweepAll({ wrap: unreadable });

            expect(jobsQueueMessages).toHaveLength(0);
            expect(info).toHaveBeenCalledWith("An orphan sweep counted a table", expect.objectContaining({ orphans: 0, skipped: 1 }));
        });

        it("is read again before the look is queued: somebody who joined since keeps the organization", async () => {
            vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");
            await seedOrganization("org-b");

            const joinsAtTheThirdRead = (ctx: Context): Context => {
                let reads = 0;
                const member = {
                    findFirst: async (options: object) => {
                        reads += 1;

                        // 1: the page's own, 2: the verdict's, 3: the one right before the look is queued.
                        if (reads === 3) {
                            await ctx.db.insert("member", { createdAt: 2, organizationId: "org-b", role: "member", userId: "user-late" });
                        }

                        return await ctx.db.member.findFirst(options);
                    },
                };

                return { ...ctx, db: Object.create(ctx.db, { member: { value: member } }) };
            };

            await sweepAll({ wrap: joinsAtTheThirdRead });

            expect(queuedLooks()).toHaveLength(0);
        });
    });

    it("queues the look, marked as the sweep's, only for an organization that goes, once the switch is on, and deletes nothing itself", async () => {
        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");
        await seedScenario();
        await sweepAll();

        expect(queuedLooks()).toStrictEqual([{ organizationId: "org-b", origin: "sweep" }]);
        expect(await organizations()).toHaveLength(5);
    });

    it("reads its switch at every page: set back to off, a later page queues nothing", async () => {
        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");

        for (const id of ["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8"]) {
            await seedOrganization(id);
        }

        const scheduled: Record<string, any>[] = [];

        await run(async (ctx) => await sweepHandler(at(ctx, 30, scheduled), {}));

        const queuedAfterFirst = queuedLooks().length;

        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "");
        await run(async (ctx) => await sweepHandler(at(ctx, 30, []), scheduled[0] as object));

        expect(queuedAfterFirst).toBe(4);
        expect(queuedLooks()).toHaveLength(4);
    });

    it("pages the table: more organizations than a page are all examined", async () => {
        for (let index = 0; index < 10; index += 1) {
            await seedOrganization(`org-${String(index)}`);
        }

        await sweepAll();

        expect(info).toHaveBeenCalledWith("An orphan sweep counted a table", expect.objectContaining({ examined: 10, orphans: 10 }));
    });
});

describe("the look, from the sweep", () => {
    const look = async (args: object, ctxWrap?: (ctx: Context) => Context): Promise<Record<string, any>[]> => {
        const scheduled: Record<string, any>[] = [];

        await run(async (ctx) => {
            const base = at(ctx, 30, scheduled);

            await lookHandler(ctxWrap ? ctxWrap(base) : base, args);
        });

        return scheduled;
    };
    const saved = async () => await run(async (ctx) => await ctx.db.idempotencyClaims.findFirst({ where: { scope: "organization-erase-row" } }));

    it("with its switch off does nothing at its first step: no saved row, no step queued", async () => {
        await seedOrganization("org-b");

        await look({ organizationId: "org-b", origin: "sweep" });

        expect(await saved()).toBeNull();
        expect(jobsQueueMessages).toHaveLength(0);
        expect(await organizations()).toStrictEqual(["org-b"]);
    });

    it("with its switch on goes on as an erasure's look does: it saves the row and queues the second step", async () => {
        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");
        await seedOrganization("org-b");

        await look({ organizationId: "org-b", origin: "sweep" });

        expect(await saved()).not.toBeNull();
        expect(queuedLooks().some((args) => args["step"] === "delete" && args["origin"] === "sweep")).toBe(true);
    });

    it("an erasure's look never asks the sweep's switch", async () => {
        await seedOrganization("org-b");

        await look({ organizationId: "org-b" });

        expect(await saved()).not.toBeNull();
    });

    it("is stopped by the switch between its two steps: nothing is deleted, and the saved row is let go", async () => {
        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");
        await seedOrganization("org-b");
        await look({ organizationId: "org-b", origin: "sweep" });

        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "");
        jobsQueueMessages.length = 0;
        await look({ organizationId: "org-b", origin: "sweep", step: "delete" });

        expect(await organizations()).toStrictEqual(["org-b"]);
        expect(await saved()).toBeNull();
        expect(jobsQueueMessages).toHaveLength(0);
    });

    it("finishes what is half done whatever the switch says: the row gone with its saved row still queues the removal", async () => {
        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "true");
        await seedOrganization("org-b");
        await look({ organizationId: "org-b", origin: "sweep" });
        await run(async (ctx) => {
            await ctx.db.delete("organization", "org-b");
        });

        vi.stubEnv("ORPHAN_ORGANIZATIONS_SWEEP_DELETE", "");
        jobsQueueMessages.length = 0;
        await look({ organizationId: "org-b", origin: "sweep" });

        expect(jobsQueueMessages.length).toBeGreaterThan(0);
        expect(await saved()).toBeNull();
    });
});

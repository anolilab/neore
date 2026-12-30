/**
 * What coding agents used on a person's computers, from the signed post (`POST /hosts/agent-usage`) to the usage page: whose rows a post can touch, what a
 * repeat, a late post and a switch-off do, and that the rows go with the computer and the account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { as, httpContext, type Paired, type Row, run, setup, state, teardown } from "../../test/gateway-token-fixtures";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.authHelpersMock(await importOriginal<object>());
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});

const { pair, registerModules } = await import("../../test/gateway-token-fixtures");
const { signedIn } = await import("../../test/signed-in");
const { resetFloodGuard, resetOwnerCache } = await import("../acp/http");
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { pruneRetainedActivity } = await import("../gdpr/retention");
const { runInShard } = await import("../lib/shard-context");
const { addDays } = await import("../usage/activity-logic");
const erase = await import("./erase");
const { getAgentUsage } = await import("./functions");
const { collectAgentUsageForExport, deleteUserAgentUsage } = await import("./gdpr");
const { hostAgentUsageHttpAction } = await import("./http");
const ingest = await import("./ingest");

const TODAY = "2026-12-30";
const NOW = Date.parse(`${TODAY}T12:00:00Z`);

/** Each post is signed a second after the one before, as a computer's are. */
let clock = NOW;

const usage = (extra: Row = {}): Row => {
    return {
        agent: "claude",
        answers: 2,
        cacheRead: 100,
        cacheWrite1h: 20,
        cacheWrite5m: 10,
        checkCode: "ab".repeat(32),
        costMicrodollars: 500,
        input: 30,
        model: "claude-opus-5",
        origin: "outside",
        output: 40,
        reasoning: 5,
        ...extra,
    };
};

const post = async (device: Pick<Paired, "deviceId" | "secret">, fields: Row, domain: "agent_usage" | "turn" = "agent_usage") => {
    clock += 1000;
    vi.setSystemTime(clock);

    const payload = JSON.stringify({ deviceId: device.deviceId, issuedAt: clock, kind: domain, v: 1, ...fields });
    const signature = await signDevicePayload(device.secret, domain, payload);
    const response = await hostAgentUsageHttpAction(
        httpContext(),
        new Request("https://example.test/hosts/agent-usage", { body: JSON.stringify({ payload, signature }), method: "POST" }),
    );

    return { json: (await response.json()) as Row, status: response.status };
};

const report = async (device: Paired, days: Row[], extra: Row = {}) => await post(device, { days, op: "days", timeZone: "UTC", ...extra });

const clear = async (device: Paired, extra: Row = {}) => await post(device, { op: "clear", ...extra });

/** The agents of rows, in their order. */
const agentsOf = (rows: Row[]): unknown[] => rows.map(({ agent }) => agent);

/** What the computer says of Pi, which it reports and takes back on its own. */
const PI: Row = { agents: ["pi"] };

const today = (...rows: Row[]): Row[] => [{ date: TODAY, rows }];

const stored = async (where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page: rows } = await ctx.db.agentUsageDaily.findMany({ limit: 5000, where });

        return rows as Row[];
    });

const page = async (userId = state.owner, args: Row = {}) =>
    (await as(userId).query(getAgentUsage as never, { fromDate: "2026-01-01", ...args } as never)) as { computers: Row[]; rows: Row[]; truncated: boolean };

const exported = async (cursor?: string) =>
    (await run(async (ctx) => await ctx.runQuery(collectAgentUsageForExport, { ...(cursor !== undefined && { cursor }), userId: state.owner }))) as {
        cursor: string | null;
        rows: Row[];
    };

const STORED = { json: { stored: true }, status: 200 };
const CLEARED = { json: { cleared: true }, status: 200 };
const STALE = { json: { error: "stale" }, status: 409 };
const REFUSED = { json: { error: "refused" }, status: 403 };

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock = NOW;
    vi.setSystemTime(NOW);
    await setup();
    await registerModules({ agent_usage_erase: erase, agent_usage_ingest: ingest });
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(() => {
    teardown();
});

describe("a computer's report", () => {
    it("replaces whole days: a repeat never adds, another day stays, and an empty day is cleared", async () => {
        const device = await pair(state.owner);
        const yesterday = { date: addDays(TODAY, -1), rows: [usage()] };

        await expect(report(device, [yesterday, ...today(usage(), usage({ agent: "codex", model: "gpt-5.4" }))])).resolves.toStrictEqual(STORED);
        await expect(report(device, today(usage({ answers: 3 })))).resolves.toStrictEqual(STORED);

        const { computers, rows } = await page();

        expect(rows).toMatchObject([
            { answers: 3, date: TODAY, model: "claude-opus-5" },
            { answers: 2, date: yesterday.date },
        ]);
        expect(computers).toStrictEqual([{ deviceId: device.deviceId, lastReportAt: clock, name: "Laptop" }]);

        await expect(report(device, today())).resolves.toStrictEqual(STORED);

        await expect(page()).resolves.toMatchObject({ rows: [{ date: yesterday.date }] });
    });

    it("touches only its own computer's rows: not another one's of the person, nor another person's", async () => {
        const [laptop, desk, stranger] = [await pair(state.owner), await pair(state.owner), await pair(state.other)];

        for (const device of [laptop, desk, stranger]) {
            await report(device, today(usage()));
        }

        await expect(report(laptop, today())).resolves.toStrictEqual(STORED);

        const left = await stored();

        expect(left.map((row) => [row.deviceId, row.userId])).toStrictEqual([
            [desk.deviceId, state.owner],
            [stranger.deviceId, state.other],
        ]);

        await clear(desk);

        expect(await stored()).toMatchObject([{ deviceId: stranger.deviceId }]);
    });

    it("answers one 401 to another domain, another computer's secret, an old time and a computer that was removed", async () => {
        const [device, other] = [await pair(state.owner), await pair(state.other)];
        const fields = { days: today(usage()), op: "days", timeZone: "UTC" };
        const removed = await pair(state.owner);

        await signedIn(state.harness, state.owner).mutation(devices.revokeDevice as never, { deviceId: removed.deviceId } as never);

        const answers = [
            await post(device, fields, "turn"),
            await post({ deviceId: device.deviceId, secret: other.secret }, fields),
            await post(device, { ...fields, issuedAt: NOW - 24 * 60 * 60 * 1000 }),
            await post(removed, fields),
        ];

        for (const answer of answers) {
            expect(answer).toStrictEqual({ json: { error: "unauthorized" }, status: 401 });
        }

        expect(await stored()).toHaveLength(0);
    });

    it("stores nothing of a post that says anything else", async () => {
        const device = await pair(state.owner);

        await expect(report(device, [{ date: addDays(TODAY, -1), rows: [usage()] }, ...today(usage({ project: "shop" }))])).resolves.toStrictEqual({
            json: { error: "malformed" },
            status: 400,
        });
        expect(await stored()).toHaveLength(0);
    });

    it("refuses a server over SSH", async () => {
        const [desktop, server] = [await pair(state.owner), await pair(state.owner)];

        await run(async (ctx) => await ctx.db.patch("devices", server.deviceId, { transport: "ssh", viaDeviceId: desktop.deviceId }));
        await expect(report(server, today(usage()))).resolves.toStrictEqual(REFUSED);
        expect(await stored()).toHaveLength(0);
    });

    it.each(["processing", "failed"])("is refused once the account's deletion is %s, and what was sent can still be taken back", async (status) => {
        const device = await pair(state.owner);

        await report(device, today(usage()));
        await run(
            async (ctx) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: NOW,
                    requestType: "deletion",
                    status,
                    userEmail: "u@example.com",
                    userId: state.owner,
                }),
        );

        await expect(report(device, today(usage({ answers: 3 })))).resolves.toStrictEqual(REFUSED);
        expect(await stored()).toMatchObject([{ answers: 2 }]);
        await expect(clear(device)).resolves.toStrictEqual(CLEARED);
        expect(await stored()).toHaveLength(0);
    });

    it("clears a day only within the last 14 days: an agent deletes its old logs, and the days they told of stay", async () => {
        const device = await pair(state.owner);
        const at = (offset: number, ...rows: Row[]): Row => {
            return { date: addDays(TODAY, offset), rows };
        };

        await report(device, [at(-15, usage()), at(-14, usage()), at(0, usage())]);

        await expect(report(device, [at(-15), at(0)])).resolves.toStrictEqual({ json: { error: "out_of_range" }, status: 400 });
        expect(await stored()).toHaveLength(3);
        await expect(report(device, [at(-15, usage({ answers: 3 })), at(-14), at(0)])).resolves.toStrictEqual(STORED);
        expect(await stored()).toMatchObject([{ answers: 3, date: addDays(TODAY, -15) }]);
    });

    it("takes days cut in the account's zone only, from 400 days back to its tomorrow", async () => {
        const device = await pair(state.owner);
        const day = (offset: number): Row[] => [{ date: addDays(TODAY, offset), rows: [usage()] }];
        const outOfRange = { json: { error: "out_of_range" }, status: 400 };

        await expect(report(device, day(-400))).resolves.toStrictEqual(STORED);
        await expect(report(device, day(1))).resolves.toStrictEqual(STORED);
        await expect(report(device, [...today(usage()), ...day(-401)])).resolves.toStrictEqual(outOfRange);
        await expect(report(device, day(2))).resolves.toStrictEqual(outOfRange);

        // 12:00 UTC is already the next day in Kiritimati.
        await run(async (ctx) => await ctx.db.insert("userSettings", { timezone: "Pacific/Kiritimati", userId: state.owner }));
        await expect(report(device, day(2))).resolves.toStrictEqual({ json: { error: "time_zone", timeZone: "Pacific/Kiritimati" }, status: 409 });
        await expect(report(device, day(2), { timeZone: "Pacific/Kiritimati" })).resolves.toStrictEqual(STORED);

        const kept = await stored();

        expect(kept.map((row) => row.date as string).toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
            addDays(TODAY, -400),
            addDays(TODAY, 1),
            addDays(TODAY, 2),
        ]);
    });

    it("is refused past sixty an hour, and can still be taken back then", async () => {
        const device = await pair(state.owner);

        await report(device, today(usage()));

        for (let count = 1; count < 60; count += 1) {
            await run(
                async (ctx) =>
                    await ctx.runMutation(ingest.recordAgentUsage, { agents: ["pi"], days: [], deviceId: device.deviceId, issuedAt: clock, timeZone: "UTC" }),
            );
        }

        await expect(report(device, today())).resolves.toStrictEqual({ json: { error: "rate_limited" }, status: 429 });
        expect(await stored()).toHaveLength(1);
        await expect(clear(device)).resolves.toStrictEqual(CLEARED);
        expect(await stored()).toHaveLength(0);
    });
});

describe("switching the reporting off at the computer", () => {
    it("deletes what it sent, and a report signed before it never brings a row back", async () => {
        const device = await pair(state.owner);

        await report(device, today(usage()));

        const late = clock + 500;

        await expect(clear(device)).resolves.toStrictEqual(CLEARED);
        expect(await stored()).toHaveLength(0);
        await expect(page()).resolves.toMatchObject({ computers: [] });

        await expect(report(device, today(usage()), { issuedAt: late })).resolves.toStrictEqual(STALE);
        expect(await stored()).toHaveLength(0);

        await expect(report(device, today(usage()))).resolves.toStrictEqual(STORED);
        // An old switch-off that arrives late deletes nothing the person has switched on since.
        await expect(clear(device, { issuedAt: late })).resolves.toStrictEqual(STALE);
        await expect(page()).resolves.toMatchObject({ rows: [{ answers: 2, date: TODAY }] });
    });

    it("never replaces a day by an older report", async () => {
        const device = await pair(state.owner);

        await report(device, today(usage({ answers: 9 })));
        await expect(report(device, today(usage()), { issuedAt: clock - 500 })).resolves.toStrictEqual(STALE);
        expect(await stored()).toMatchObject([{ answers: 9 }]);
    });

    it("shows no row that still waits for its deletion, and the rest of them goes in a job that leaves what came later", async () => {
        const device = await pair(state.owner);
        const row = { ...usage(), date: TODAY, deviceId: device.deviceId, issuedAt: 1, userId: state.owner };

        await run(async (ctx) => {
            for (let index = 0; index < erase.COMPUTER_ERASE_BATCH + 5; index += 1) {
                await ctx.db.insert("agentUsageDaily", row);
            }
        });
        await clear(device);

        const cleared = clock;

        expect(await stored()).toHaveLength(5);

        await report(device, [{ date: addDays(TODAY, -1), rows: [usage()] }]);

        await expect(page()).resolves.toMatchObject({ rows: [{ answers: 2, date: addDays(TODAY, -1) }] });
        await expect(exported()).resolves.toMatchObject({ rows: [{ answers: 2, date: addDays(TODAY, -1) }] });

        await run(async (ctx) => await ctx.runMutation(erase.eraseComputerRowsJob, { deviceId: device.deviceId, upTo: cleared, userId: state.owner }));

        expect(await stored()).toMatchObject([{ date: addDays(TODAY, -1) }]);
    });
});

describe("one agent among others", () => {
    it("is reported on its own: its days and those of the others leave each other alone", async () => {
        const device = await pair(state.owner);

        await expect(report(device, today(usage()))).resolves.toStrictEqual(STORED);
        await expect(report(device, today(usage({ agent: "pi" })), PI)).resolves.toStrictEqual(STORED);
        expect(agentsOf(await stored())).toStrictEqual(["claude", "pi"]);

        await expect(report(device, today())).resolves.toStrictEqual(STORED);
        await expect(page()).resolves.toMatchObject({ rows: [{ agent: "pi" }] });
        await expect(report(device, today(), PI)).resolves.toStrictEqual(STORED);
        expect(await stored()).toHaveLength(0);
    });

    it("is OpenCode as well, with a time of its own for what was taken back", async () => {
        const device = await pair(state.owner);
        const openCode: Row = { agents: ["opencode"] };

        await expect(report(device, today(usage({ agent: "pi" })), PI)).resolves.toStrictEqual(STORED);
        await expect(report(device, today(usage({ agent: "opencode" })), openCode)).resolves.toStrictEqual(STORED);
        expect(agentsOf(await stored())).toStrictEqual(["pi", "opencode"]);

        await expect(clear(device, openCode)).resolves.toStrictEqual(CLEARED);
        expect(agentsOf(await stored())).toStrictEqual(["pi"]);
        await expect(page()).resolves.toMatchObject({ rows: [{ agent: "pi" }] });
    });

    it("is taken back with its rows alone, whatever their age, and a report of it signed before that brings nothing back", async () => {
        const [device, desk] = [await pair(state.owner), await pair(state.owner)];
        const old = { date: addDays(TODAY, -80) };

        await report(desk, today(usage({ agent: "pi" })), PI);
        await report(device, [{ ...old, rows: [usage({ agent: "codex" })] }, ...today(usage())]);
        await report(device, [{ ...old, rows: [usage({ agent: "pi" })] }, ...today(usage({ agent: "pi" }))], PI);

        const late = clock + 500;

        await expect(clear(device, PI)).resolves.toStrictEqual(CLEARED);
        await expect(report(device, today(usage({ agent: "pi" })), { ...PI, issuedAt: late })).resolves.toStrictEqual(STALE);

        const left = await stored({ deviceId: device.deviceId });

        expect(left.map(({ agent, date }) => [agent, date])).toStrictEqual([
            ["codex", old.date],
            ["claude", TODAY],
        ]);
        expect(await stored({ deviceId: desk.deviceId })).toHaveLength(1);
        await expect(page()).resolves.toMatchObject({ computers: [{}, {}] });

        // Ticked again, it is told of anew, also after the others' next report.
        await expect(report(device, today(usage()))).resolves.toStrictEqual(STORED);
        await expect(report(device, today(usage({ agent: "pi" })), PI)).resolves.toStrictEqual(STORED);
        await expect(page(state.owner, { deviceId: device.deviceId })).resolves.toMatchObject({
            rows: [{ agent: "claude" }, { agent: "pi" }, { agent: "codex" }],
        });
    });

    it("shows none of its rows that still wait for their deletion, and the job leaves the others'", async () => {
        const device = await pair(state.owner);
        const row = { ...usage(), date: TODAY, deviceId: device.deviceId, issuedAt: 1, userId: state.owner };

        await run(async (ctx) => {
            await ctx.db.insert("agentUsageDaily", row);

            for (let index = 0; index < erase.COMPUTER_ERASE_BATCH + 5; index += 1) {
                await ctx.db.insert("agentUsageDaily", { ...row, agent: "pi" });
            }
        });
        await clear(device, PI);
        expect(await stored({ agent: "pi" })).toHaveLength(5);

        // The next report of another agent must not forget that they were taken back.
        await report(device, [{ date: addDays(TODAY, -1), rows: [usage()] }]);
        await expect(exported()).resolves.toMatchObject({ rows: [{ agent: "claude" }, { agent: "claude" }] });
        await expect(page()).resolves.toMatchObject({ rows: [{ agent: "claude" }, { agent: "claude" }] });

        await run(
            async (ctx) => await ctx.runMutation(erase.eraseComputerRowsJob, { agents: ["pi"], deviceId: device.deviceId, upTo: clock, userId: state.owner }),
        );

        expect(agentsOf(await stored())).toStrictEqual(["claude", "claude"]);
    });

    it("goes with the switch-off, which names no agent", async () => {
        const device = await pair(state.owner);

        await report(device, today(usage()));
        await report(device, today(usage({ agent: "pi" })), PI);
        await expect(clear(device)).resolves.toStrictEqual(CLEARED);
        expect(await stored()).toHaveLength(0);
    });
});

describe("the usage page's read", () => {
    it("counts the same answers of two computers once, and shows one computer alone", async () => {
        const [first, second, third] = [await pair(state.owner), await pair(state.owner), await pair(state.owner)];

        await report(first, today(usage()));
        await report(second, today(usage()));
        await report(third, today(usage({ answers: 5, checkCode: "cd".repeat(32), costMicrodollars: undefined })));

        const all = await page();

        expect(all.rows).toMatchObject([{ answers: 7, costMicrodollars: 500, costMissing: true }]);
        expect(all.rows[0]).not.toHaveProperty("checkCode");

        const one = await page(state.owner, { deviceId: third.deviceId });

        expect(one.rows).toMatchObject([{ answers: 5 }]);
        expect(one.computers).toHaveLength(3);
    });

    it("answers nothing of another person's computer", async () => {
        const device = await pair(state.other);

        await report(device, today(usage()));

        await expect(page(state.owner, { deviceId: device.deviceId })).resolves.toStrictEqual({ computers: [], rows: [], truncated: false });
        await expect(page(state.owner)).resolves.toStrictEqual({ computers: [], rows: [], truncated: false });
    });

    it("leaves the oldest day of a cut read out whole", async () => {
        const device = await pair(state.owner);
        const old = addDays(TODAY, -1);

        await report(device, today(usage()));
        await run(async (ctx) => {
            for (let index = 0; index < 4000; index += 1) {
                await ctx.db.insert("agentUsageDaily", {
                    ...usage({ model: `m-${String(index)}` }),
                    date: old,
                    deviceId: device.deviceId,
                    issuedAt: clock,
                    userId: state.owner,
                });
            }
        });

        const { rows, truncated } = await page();

        expect(truncated).toBe(true);
        expect(rows).toMatchObject([{ date: TODAY }]);
    });
});

describe("the end of the rows", () => {
    it("goes with the computer that is removed, and leaves the others'", async () => {
        const [gone, kept] = [await pair(state.owner), await pair(state.owner)];

        await report(gone, today(usage()));
        await report(kept, today(usage()));
        await signedIn(state.harness, state.owner).mutation(devices.revokeDevice as never, { deviceId: gone.deviceId } as never);

        expect(await stored()).toMatchObject([{ deviceId: kept.deviceId }]);
    });

    it("goes with the account, past one batch, and leaves another person's", async () => {
        const [mine, other] = [await pair(state.owner), await pair(state.other)];

        await report(other, today(usage()));
        await run(async (ctx) => {
            for (let index = 0; index < 501; index += 1) {
                await ctx.db.insert("agentUsageDaily", { ...usage(), date: TODAY, deviceId: mine.deviceId, issuedAt: 1, userId: state.owner });
            }
        });

        const erased = async () => await run(async (ctx) => await ctx.runMutation(deleteUserAgentUsage, { userId: state.owner }));

        await expect(erased()).resolves.toStrictEqual({ hasMore: true });
        await expect(erased()).resolves.toStrictEqual({ hasMore: false });
        expect(await stored()).toMatchObject([{ userId: state.other }]);
    });

    it("exports the person's numbers with the computer's name, page after page, and no check code", async () => {
        const [mine, other] = [await pair(state.owner), await pair(state.other)];

        await report(other, today(usage({ model: "not-mine" })));
        await report(mine, today(usage()));
        await run(async (ctx) => {
            for (let index = 0; index < 500; index += 1) {
                await ctx.db.insert("agentUsageDaily", { ...usage(), date: "2026-06-01", deviceId: mine.deviceId, issuedAt: clock, userId: state.owner });
            }
        });

        const first = await exported();
        const second = await exported(first.cursor ?? undefined);
        const { checkCode, ...numbers } = usage();

        expect(checkCode).toBeDefined();
        expect(first.rows[0]).toStrictEqual({ ...numbers, computer: "Laptop", date: TODAY });
        expect([first.rows.length, second.rows.length, second.cursor]).toStrictEqual([500, 1, null]);
        expect(JSON.stringify([first, second])).not.toContain("not-mine");
    });

    it("exports no row of a removed computer that still waits for its deletion", async () => {
        const [gone, kept] = [await pair(state.owner), await pair(state.owner)];

        await report(kept, today(usage()));
        await signedIn(state.harness, state.owner).mutation(devices.revokeDevice as never, { deviceId: gone.deviceId } as never);
        await run(
            async (ctx) =>
                await ctx.db.insert("agentUsageDaily", {
                    ...usage({ answers: 9 }),
                    date: TODAY,
                    deviceId: gone.deviceId,
                    issuedAt: clock,
                    userId: state.owner,
                }),
        );

        await expect(exported()).resolves.toMatchObject({ rows: [{ answers: 2 }] });
        await expect(page()).resolves.toMatchObject({ rows: [{ answers: 2 }] });
    });

    it("wakes a shard nobody visits when its oldest row ends, and after that for the next one", async () => {
        const device = await pair(state.owner);
        const old = addDays(TODAY, -300);
        const endOf = (date: string): number => Date.parse(`${addDays(date, 401)}T00:00:00Z`);
        const retentionDue = async (): Promise<unknown> =>
            await run(async (ctx) => {
                const census = await ctx.db.shardActivity.findFirst({ where: { shardKey: state.owner } });

                return census?.retentionDueAt;
            });

        await runInShard(state.owner, async () => {
            await report(device, [...today(usage()), { date: old, rows: [usage()] }]);
            await expect(retentionDue()).resolves.toBe(endOf(old));

            vi.setSystemTime(endOf(old));
            await run(async (ctx) => await ctx.runMutation(pruneRetainedActivity, {}));
            await expect(retentionDue()).resolves.toBe(endOf(TODAY));
        });

        expect(await stored()).toMatchObject([{ date: TODAY }]);
    });

    it("is pruned with the usage rows, after 400 days", async () => {
        const device = await pair(state.owner);

        await report(device, [{ date: addDays(TODAY, -400), rows: [usage()] }, ...today(usage())]);

        const pruned = async () => await run(async (ctx) => await ctx.runMutation(pruneRetainedActivity, {}));

        await expect(pruned()).resolves.toMatchObject({ agentUsageDaily: 0 });

        vi.setSystemTime(NOW + 24 * 60 * 60 * 1000);

        await expect(pruned()).resolves.toMatchObject({ agentUsageDaily: 1 });
        expect(await stored()).toMatchObject([{ date: TODAY }]);
    });
});

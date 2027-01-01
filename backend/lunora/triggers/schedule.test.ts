import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { getDueScheduleTriggers } from "./functions";
import {
    checkDueTriggers,
    dueScheduleStep,
    findNextCronTime,
    getNextCronTime,
    isHourlyOrSlowerCronExpression,
    isValidCronExpression,
    movePendingSlot,
    TRIGGER_BATCH_SIZE,
} from "./schedule";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

describe("getNextCronTime", () => {
    // Use a fixed reference: 2026-03-12 10:30:00 UTC (Thursday, dow=4)
    const REF = new Date("2026-03-12T10:30:00Z").getTime();

    it("should return the next minute for '* * * * *'", () => {
        const next = getNextCronTime("* * * * *", REF);

        expect(next).toBe(new Date("2026-03-12T10:31:00Z").getTime());
    });

    it("should parse specific minute values", () => {
        // "45 * * * *" — next :45 after 10:30 is 10:45
        const next = getNextCronTime("45 * * * *", REF);

        expect(new Date(next).getMinutes()).toBe(45);
        expect(next).toBe(new Date("2026-03-12T10:45:00Z").getTime());
    });

    it("should parse step expressions (*/15)", () => {
        // "*/15 * * * *" — minutes 0,15,30,45 — next after 10:30 is 10:45
        const next = getNextCronTime("*/15 * * * *", REF);

        expect(new Date(next).getMinutes()).toBe(45);
    });

    it("should parse range expressions (9-17)", () => {
        // "0 9-17 * * *" — every hour at :00 from 9-17 — next after 10:30 is 11:00
        const next = getNextCronTime("0 9-17 * * *", REF);

        expect(new Date(next).getUTCHours()).toBe(11);
        expect(new Date(next).getUTCMinutes()).toBe(0);
    });

    it("should parse comma-separated lists", () => {
        // "0 8,12,18 * * *" — next after 10:30 is 12:00
        const next = getNextCronTime("0 8,12,18 * * *", REF);
        const d = new Date(next);

        expect(d.getUTCHours()).toBe(12);
        expect(d.getUTCMinutes()).toBe(0);
    });

    it("should handle day-of-week filtering", () => {
        // "0 9 * * 1" — Mondays at 09:00 — ref is Thursday, so next Monday
        const next = getNextCronTime("0 9 * * 1", REF);
        const d = new Date(next);

        expect(d.getDay()).toBe(1); // Monday
    });

    it("should return fallback (1h) for invalid expressions", () => {
        expect(getNextCronTime("invalid", REF)).toBe(REF + 3_600_000);
        expect(getNextCronTime("* *", REF)).toBe(REF + 3_600_000);
        expect(getNextCronTime("", REF)).toBe(REF + 3_600_000);
    });

    it("should handle step=0 gracefully (no infinite loop)", () => {
        // "0/0 * * * *" — step=0 is invalid, should fall back to wildcard
        const next = getNextCronTime("0/0 * * * *", REF);

        expect(next).toBeGreaterThan(REF);
    });

    it("should handle month filtering", () => {
        // "0 0 1 4 *" — midnight on April 1st — within 31-day window from March 12
        const next = getNextCronTime("0 0 1 4 *", REF);
        const d = new Date(next);

        expect(d.getMonth()).toBe(3); // April (0-indexed)
        expect(d.getDate()).toBe(1);
    });

    it("finds a run months beyond the old 31-day window", () => {
        // "0 0 1 12 *" — December is ~9 months away. It used to fall back to one hour from now.
        const next = getNextCronTime("0 0 1 12 *", REF);

        expect(next).toBe(new Date("2026-12-01T00:00:00Z").getTime());
    });

    it("rejects an expression with an unknown field instead of reading it as a wildcard", () => {
        expect(findNextCronTime("bad 0 * * *", NOW)).toBeUndefined();
    });

    it("returns undefined from findNextCronTime when the schedule never fires", () => {
        // Feb 30 does not exist, so no fallback may be armed as a due run.
        expect(findNextCronTime("0 0 30 2 *", REF)).toBeUndefined();
    });

    it("finds Feb 29 on a leap year within the search window", () => {
        expect(findNextCronTime("0 0 29 2 *", REF)).toBe(new Date("2028-02-29T00:00:00Z").getTime());
    });

    it("should always return a time after the reference", () => {
        const expressions = ["* * * * *", "0 0 * * *", "30 10 * * *", "*/5 * * * *"];

        for (const expression of expressions) {
            expect(getNextCronTime(expression, REF)).toBeGreaterThan(REF);
        }
    });
});

describe(isValidCronExpression, () => {
    it("accepts the schedule format and refuses anything the parser would read as a wildcard", () => {
        for (const valid of ["0 9 * * 1", "*/15 * * * *", "0 8,12,18 * * *", "0 9 1-5 * *", "30 23 31 12 6"]) {
            expect(isValidCronExpression(valid), valid).toBe(true);
        }

        for (const invalid of [
            "",
            "* * * *",
            "0 9 * * * *",
            "60 * * * *",
            "0 24 * * *",
            "0 0 0 * *",
            "0 0 * 13 *",
            "0 0 * * 7",
            "*/0 * * * *",
            "a b c d e",
            "5-1 * * * *",
            "1-5/2 * * * *",
        ]) {
            expect(isValidCronExpression(invalid), invalid).toBe(false);
        }
    });
});

describe("isHourlyOrSlowerCronExpression", () => {
    it("accepts expressions that fire at most once an hour", () => {
        expect(isHourlyOrSlowerCronExpression("0 9 * * 1")).toBe(true);
        expect(isHourlyOrSlowerCronExpression("30 * * * *")).toBe(true);
        expect(isHourlyOrSlowerCronExpression("0 */2 * * *")).toBe(true);
    });

    it("refuses any minute field that repeats within an hour", () => {
        expect(isHourlyOrSlowerCronExpression("* * * * *")).toBe(false);
        expect(isHourlyOrSlowerCronExpression("*/5 * * * *")).toBe(false);
        expect(isHourlyOrSlowerCronExpression("0,30 * * * *")).toBe(false);
        expect(isHourlyOrSlowerCronExpression("0-30 * * * *")).toBe(false);
    });

    it("refuses anything that is not a valid 5-field expression", () => {
        expect(isHourlyOrSlowerCronExpression("")).toBe(false);
        expect(isHourlyOrSlowerCronExpression("0 9 * *")).toBe(false);
    });
});

const NOW = new Date("2026-03-12T10:30:00Z").getTime();
const AT_MOST_HOURLY_RE = /at most hourly/;

describe("dueScheduleStep", () => {
    it("switches off a per-minute schedule instead of running it", () => {
        const step = dueScheduleStep("* * * * *", NOW);

        expect(step).toMatchObject({ kind: "switchOff" });
        expect(step.kind === "switchOff" && step.reason).toMatch(AT_MOST_HOURLY_RE);
    });

    it("switches off a schedule that never fires", () => {
        expect(dueScheduleStep("0 0 30 2 *", NOW)).toMatchObject({ kind: "switchOff" });
    });

    it("runs an hourly schedule and arms its next time", () => {
        expect(dueScheduleStep("30 * * * *", NOW)).toEqual({ kind: "run", nextTime: findNextCronTime("30 * * * *", NOW) });
    });

    it("runs a trigger that has no cron expression without arming a time", () => {
        expect(dueScheduleStep(undefined, NOW)).toEqual({ kind: "run" });
    });
});

describe("findNextCronTime in a time zone", () => {
    const at = (iso: string): number => Date.parse(iso);
    const NEW_YORK = "America/New_York";
    const BERLIN = "Europe/Berlin";

    it("reads the fields as local time", () => {
        // 09:00 in New York is 13:00Z in summer time and 14:00Z in winter time.
        expect(findNextCronTime("0 9 * * *", at("2026-07-01T00:00:00Z"), NEW_YORK)).toBe(at("2026-07-01T13:00:00Z"));
        expect(findNextCronTime("0 9 * * *", at("2026-01-15T00:00:00Z"), NEW_YORK)).toBe(at("2026-01-15T14:00:00Z"));
    });

    it("matches day of month and weekday on the local date", () => {
        // Monday 00:00 in Tokyo (UTC+9) is Sunday 15:00Z.
        expect(findNextCronTime("0 0 * * 1", at("2026-03-12T00:00:00Z"), "Asia/Tokyo")).toBe(at("2026-03-15T15:00:00Z"));
        // The 1st at 00:30 in Los Angeles (UTC-7 in May) is the 1st at 07:30Z.
        expect(findNextCronTime("30 0 1 * *", at("2026-05-02T00:00:00Z"), "America/Los_Angeles")).toBe(at("2026-06-01T07:30:00Z"));
    });

    it("starts from the local date when it differs from the UTC date", () => {
        // 2026-03-12T03:00Z is still the 11th (23:00) in New York, so 23:30 is the same evening.
        expect(findNextCronTime("30 23 * * *", at("2026-03-12T03:00:00Z"), NEW_YORK)).toBe(at("2026-03-12T03:30:00Z"));
    });

    describe("spring forward", () => {
        it("runs a time inside the gap just after it, in a zone behind UTC", () => {
            // 2026-03-08 02:30 does not exist in New York; the clocks jump from 02:00 EST to 03:00 EDT.
            expect(findNextCronTime("30 2 * * *", at("2026-03-08T00:00:00Z"), NEW_YORK)).toBe(at("2026-03-08T07:30:00Z"));
        });

        it("runs a time inside the gap just after it, in a zone ahead of UTC", () => {
            // 2026-03-29 02:30 does not exist in Berlin; the clocks jump from 02:00 CET to 03:00 CEST.
            expect(findNextCronTime("30 2 * * *", at("2026-03-29T00:00:00Z"), BERLIN)).toBe(at("2026-03-29T01:30:00Z"));
        });

        it("fires once on the gap day and returns to the normal hour the day after", () => {
            const gapRun = findNextCronTime("30 2 * * *", at("2026-03-08T00:00:00Z"), NEW_YORK)!;

            expect(findNextCronTime("30 2 * * *", gapRun, NEW_YORK)).toBe(at("2026-03-09T06:30:00Z"));
        });

        it("keeps the local hour across the change for a time outside the gap", () => {
            expect(findNextCronTime("0 9 * * *", at("2026-03-07T15:00:00Z"), NEW_YORK)).toBe(at("2026-03-08T13:00:00Z"));
            expect(findNextCronTime("0 9 * * *", at("2026-03-08T13:00:00Z"), NEW_YORK)).toBe(at("2026-03-09T13:00:00Z"));
        });
    });

    describe("fall back", () => {
        it("runs an ambiguous time once, at its earlier occurrence, in a zone behind UTC", () => {
            // 2026-11-01 01:30 happens twice in New York: 05:30Z (EDT) and 06:30Z (EST).
            const first = findNextCronTime("30 1 * * *", at("2026-11-01T00:00:00Z"), NEW_YORK)!;

            expect(first).toBe(at("2026-11-01T05:30:00Z"));
            // The repeat hour does not fire again: the next run is the following day.
            expect(findNextCronTime("30 1 * * *", first, NEW_YORK)).toBe(at("2026-11-02T06:30:00Z"));
        });

        it("runs an ambiguous time once, at its earlier occurrence, in a zone ahead of UTC", () => {
            // 2026-10-25 02:30 happens twice in Berlin: 00:30Z (CEST) and 01:30Z (CET).
            const first = findNextCronTime("30 2 * * *", at("2026-10-25T00:00:00Z"), BERLIN)!;

            expect(first).toBe(at("2026-10-25T00:30:00Z"));
            expect(findNextCronTime("30 2 * * *", first, BERLIN)).toBe(at("2026-10-26T01:30:00Z"));
        });
    });

    describe("missing or unusable zones", () => {
        const REF = at("2026-03-12T10:30:00Z");
        const utc = findNextCronTime("0 9 * * *", REF);

        it("reads an invalid zone as UTC", () => {
            expect(findNextCronTime("0 9 * * *", REF, "Not/AZone")).toBe(utc);
            expect(utc).toBe(at("2026-03-13T09:00:00Z"));
        });

        it("reads a missing, null or empty zone as UTC", () => {
            expect(findNextCronTime("0 9 * * *", REF, undefined)).toBe(utc);
            expect(findNextCronTime("0 9 * * *", REF, null)).toBe(utc);
            expect(findNextCronTime("0 9 * * *", REF, "")).toBe(utc);
        });

        it("treats an explicit UTC zone like none", () => {
            expect(findNextCronTime("0 9 * * *", REF, "UTC")).toBe(utc);
            expect(findNextCronTime("0 9 * * *", REF, "Etc/UTC")).toBe(utc);
        });
    });

    it("still finds a schedule that never fires, and a leap day, in a zone", () => {
        expect(findNextCronTime("0 0 30 2 *", at("2026-03-12T00:00:00Z"), NEW_YORK)).toBeUndefined();
        expect(findNextCronTime("0 0 29 2 *", at("2026-03-12T00:00:00Z"), NEW_YORK)).toBe(at("2028-02-29T05:00:00Z"));
    });
});

describe("dueScheduleStep with a zone", () => {
    it("arms the next run in the trigger's zone", () => {
        const now = Date.parse("2026-07-01T00:00:00Z");

        expect(dueScheduleStep("0 9 * * *", now, "America/New_York")).toEqual({ kind: "run", nextTime: Date.parse("2026-07-01T13:00:00Z") });
        expect(dueScheduleStep("0 9 * * *", now, "Not/AZone")).toEqual({ kind: "run", nextTime: Date.parse("2026-07-01T09:00:00Z") });
    });
});

describe("a stored schedule's time zone", () => {
    it("reads a schedule with a stored zone in that zone, with no marker", () => {
        const now = Date.parse("2026-07-01T00:00:00Z");

        expect(dueScheduleStep("0 9 * * *", now, "America/New_York")).toEqual({ kind: "run", nextTime: Date.parse("2026-07-01T13:00:00Z") });
    });
});

describe(movePendingSlot, () => {
    const at = (iso: string): number => Date.parse(iso);
    const BERLIN = "Europe/Berlin";
    const NEW_YORK = "America/New_York";
    const move = (cron: string, pending: string, from: string | undefined, to: string, now: string): string =>
        new Date(movePendingSlot(cron, at(pending), from, to, at(now))).toISOString();

    it("keeps the slot's wall-clock time after a flight west, so the 09:00 that already ran does not run again", () => {
        // 09:00 on the 24th ran in Berlin; the next match in New York would be 09:00 on the 24th once more.
        expect(move("0 9 * * *", "2026-12-25T08:00:00Z", BERLIN, NEW_YORK, "2026-12-24T10:00:00Z")).toBe("2026-12-25T14:00:00.000Z");
    });

    it("runs a slot at once when its time has already passed in the new zone, instead of losing it", () => {
        // 09:00 on the 24th has not come in New York (it is 08:00), but it is 14:00 in Berlin.
        expect(move("0 9 * * *", "2026-12-24T14:00:00Z", NEW_YORK, BERLIN, "2026-12-24T13:00:00Z")).toBe("2026-12-24T13:00:00.000Z");
    });

    it("ends where it began after a round trip", () => {
        const now = "2026-12-24T10:00:00Z";
        const away = move("0 9 * * 1-5", "2026-12-25T08:00:00Z", BERLIN, NEW_YORK, now);

        expect(move("0 9 * * 1-5", away, NEW_YORK, BERLIN, now)).toBe("2026-12-25T08:00:00.000Z");
    });

    it("leaves a slot that is already due to the sweep, and one in the same zone alone", () => {
        expect(move("0 9 * * *", "2026-12-24T08:00:00Z", BERLIN, NEW_YORK, "2026-12-24T08:00:30Z")).toBe("2026-12-24T08:00:00.000Z");
        expect(move("0 9 * * *", "2026-12-25T09:00:00Z", undefined, "UTC", "2026-12-24T10:00:00Z")).toBe("2026-12-25T09:00:00.000Z");
    });

    it("keeps an interval going: the same instant where it is a slot in the new zone, else the first slot there", () => {
        expect(move("0 * * * *", "2026-12-24T11:00:00Z", BERLIN, NEW_YORK, "2026-12-24T10:20:00Z")).toBe("2026-12-24T11:00:00.000Z");
        // India is half an hour off the hour: 16:00 there is 10:30 UTC.
        expect(move("0 * * * *", "2026-12-24T11:00:00Z", BERLIN, "Asia/Kolkata", "2026-12-24T10:20:00Z")).toBe("2026-12-24T10:30:00.000Z");
    });

    it("keeps a window of hours going too, so a flight west loses none of the hours it adds", () => {
        // 14:30 in Berlin is 08:30 in New York: 15:00 there is 09:00 here, the window's first hour.
        expect(move("0 9-17 * * *", "2026-12-24T14:00:00Z", BERLIN, NEW_YORK, "2026-12-24T13:30:00Z")).toBe("2026-12-24T14:00:00.000Z");
        // The window is over in Berlin and still open in New York.
        expect(move("0 9-17 * * *", "2026-12-25T08:00:00Z", BERLIN, NEW_YORK, "2026-12-24T16:30:00Z")).toBe("2026-12-24T17:00:00.000Z");
        // One hour written as a range is a time of day.
        expect(move("0 9-9 * * *", "2026-12-25T08:00:00Z", BERLIN, NEW_YORK, "2026-12-24T10:00:00Z")).toBe("2026-12-25T14:00:00.000Z");
    });

    it("reads the slot's time by the clock of the day it falls on, across a clock change", () => {
        // New York changes its clocks on 2026-03-08: 09:00 there is 13:00 UTC from that day.
        expect(move("0 9 * * 1", "2026-03-09T08:00:00Z", BERLIN, NEW_YORK, "2026-03-06T10:00:00Z")).toBe("2026-03-09T13:00:00.000Z");
    });
});

const insertTriggerRow = async (harness: ReturnType<typeof lunoraTest>, overrides: Record<string, unknown>): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("triggers", {
                createdAt: 1,
                enabled: true,
                model: "m",
                name: "Trigger",
                triggerCount: 0,
                updatedAt: 1,
                userId: "user-a",
                ...overrides,
            }),
    );

const scheduleRow = (nextTriggerAt: number): Record<string, unknown> => {
    return {
        cronExpression: "0 9 * * *",
        nextTriggerAt,
        type: "schedule",
    };
};

const eventRow = (nextTriggerAt: number): Record<string, unknown> => {
    return {
        nextTriggerAt,
        type: "event",
    };
};

const followUps = (harness: ReturnType<typeof lunoraTest>) =>
    harness.scheduler.list().filter((job) => job.functionPath === "triggers_schedule:checkDueTriggers");

const executeJobs = (harness: ReturnType<typeof lunoraTest>) => harness.scheduler.list().filter((job) => job.functionPath?.includes("executeTrigger") === true);

describe("checkDueTriggers", () => {
    type SweepHarness = ReturnType<typeof lunoraTest>;

    const SWEEP_NOW = Date.parse("2026-07-01T10:30:00Z");
    const CLOSED_REASON = "Skipped: your account is closed";
    const PAUSED_REASON = "Skipped: paused";

    const sweep = async (harness: SweepHarness): Promise<void> => await harness.run(async (ctx: any) => await ctx.runMutation(checkDueTriggers, {}));

    const insert = async (harness: SweepHarness, table: string, row: Record<string, unknown>): Promise<string> =>
        String(await harness.run(async (ctx: any) => await ctx.db.insert(table as never, row as never)));

    const insertUser = async (harness: SweepHarness, overrides: Record<string, unknown> = {}): Promise<string> =>
        await insert(harness, "user", {
            createdAt: 1,
            email: "a@example.com",
            emailVerified: true,
            name: "Ada",
            updatedAt: 1,
            ...overrides,
        });

    const insertBot = async (harness: SweepHarness, userId: string, overrides: Record<string, unknown> = {}): Promise<string> =>
        await insert(harness, "bots", {
            computerEnabled: false,
            createdAt: 1,
            instructions: "",
            model: "m",
            name: "Bot",
            updatedAt: 1,
            userId,
            ...overrides,
        });

    const insertTrigger = async (harness: SweepHarness, userId: string, overrides: Record<string, unknown> = {}): Promise<string> =>
        await insert(harness, "triggers", {
            createdAt: 1,
            cronExpression: "0 9 * * *",
            enabled: true,
            model: "m",
            name: "Daily",
            nextTriggerAt: 1,
            triggerCount: 0,
            type: "schedule",
            updatedAt: 1,
            userId,
            ...overrides,
        });

    const readTrigger = async (harness: SweepHarness, id: string): Promise<any> =>
        await harness.run(async (ctx: any) => await ctx.db.get("triggers", id as never));

    const withHarness = async (run: (harness: SweepHarness) => Promise<void>, { now }: { now?: number } = {}): Promise<void> => {
        if (now !== undefined) {
            vi.useFakeTimers({ now, toFake: ["Date"] });
        }

        registerModule(registry, "triggers_functions", { getDueScheduleTriggers });
        const harness = lunoraTest(schema as never);

        try {
            await run(harness);
        } finally {
            harness.close();

            if (now !== undefined) {
                vi.useRealTimers();
            }
        }
    };

    it("skips the slot of a suspended owner: the routine stays on, moves to its next slot and starts nothing", async () => {
        await withHarness(async (harness) => {
            const userId = await insertUser(harness, { banned: true });
            const triggerId = await insertTrigger(harness, userId);
            const secondTriggerId = await insertTrigger(harness, userId);

            await sweep(harness);

            for (const id of [triggerId, secondTriggerId]) {
                const trigger = await readTrigger(harness, id);

                expect(trigger).toMatchObject({ enabled: true, lastError: CLOSED_REASON });
                expect(trigger.nextTriggerAt).toBeGreaterThan(Date.now());
                expect(harness.scheduler.list().filter((job) => job.args.triggerId === id)).toStrictEqual([]);
            }
        });
    });

    it("reads account, pause and zone state once for a batch of the same owner's due triggers", async () => {
        await withHarness(
            async (harness) => {
                const userId = await insertUser(harness);
                const botId = await insertBot(harness, userId);

                await insert(harness, "userSettings", { timezone: "Europe/Berlin", userId });

                const triggerIds: string[] = [];

                for (let index = 0; index < 5; index += 1) {
                    triggerIds.push(
                        await insertTrigger(harness, userId, {
                            botId,
                            name: `Daily ${String(index)}`,
                            timezone: "Europe/Berlin",
                            timezoneMode: "follow",
                        }),
                    );
                }

                await warmGlobalDb(harness);
                const { cost } = await measureDb(async () => await sweep(harness));

                // One account closure read, one preferences read, one bot read and one person zone read for all five triggers.
                expect(cost.global).toBe(2);
                expect(cost.byTable.user).toBe(1);
                expect(cost.byTable.scimUsers).toBe(1);
                expect(cost.byTable.aiUserPreferences).toBe(1);
                expect(cost.byTable.userSettings).toBe(1);
                // The bot row once, plus one scheduler lookup for each of the five scheduled runs.
                expect(cost.byTable["(get probe)"]).toBe(6);

                const jobs = harness.scheduler.list().filter((job) => job.args.triggerId !== undefined);

                expect(jobs).toHaveLength(5);

                for (const id of triggerIds) {
                    const trigger = await readTrigger(harness, id);

                    expect(jobs.filter((job) => job.args.triggerId === id)).toHaveLength(1);
                    expect(trigger).toMatchObject({ enabled: true });
                    expect(trigger.lastError).toBeUndefined();
                    expect(trigger.nextTriggerAt).toBeGreaterThan(SWEEP_NOW);
                }
            },
            { now: SWEEP_NOW },
        );
    });

    it("checks the bot's own pause, so a paused bot is skipped and another bot of the same owner runs", async () => {
        await withHarness(
            async (harness) => {
                const userId = await insertUser(harness);
                const pausedBotId = await insertBot(harness, userId, { name: "Paused", pausedAt: 1 });
                const runningBotId = await insertBot(harness, userId, { name: "Running" });
                const pausedTriggerId = await insertTrigger(harness, userId, { botId: pausedBotId });
                const runningTriggerId = await insertTrigger(harness, userId, { botId: runningBotId });

                await warmGlobalDb(harness);
                const { cost } = await measureDb(async () => await sweep(harness));

                expect(cost.byTable.aiUserPreferences).toBe(1);
                expect(cost.global).toBe(2);
                expect(await readTrigger(harness, pausedTriggerId)).toMatchObject({ enabled: true, lastError: PAUSED_REASON });
                expect(harness.scheduler.list().filter((job) => job.args.triggerId === pausedTriggerId)).toStrictEqual([]);
                const running = await readTrigger(harness, runningTriggerId);

                expect(running.lastError).toBeUndefined();
                expect(harness.scheduler.list().filter((job) => job.args.triggerId === runningTriggerId)).toHaveLength(1);
            },
            { now: SWEEP_NOW },
        );
    });

    it("moves each following trigger by its own stored zone, reading the person's zone once", async () => {
        await withHarness(
            async (harness) => {
                const userId = await insertUser(harness);

                await insert(harness, "userSettings", { timezone: "Europe/Berlin", userId });

                const newYorkId = await insertTrigger(harness, userId, { timezone: "America/New_York", timezoneMode: "follow" });
                const tokyoId = await insertTrigger(harness, userId, { timezone: "Asia/Tokyo", timezoneMode: "follow" });
                const expected = (storedZone: string): number =>
                    movePendingSlot("0 9 * * *", findNextCronTime("0 9 * * *", SWEEP_NOW, storedZone)!, storedZone, "Europe/Berlin", SWEEP_NOW);

                await warmGlobalDb(harness);
                const { cost } = await measureDb(async () => await sweep(harness));

                expect(cost.global).toBe(2);
                expect(cost.byTable.userSettings).toBe(1);

                const newYork = await readTrigger(harness, newYorkId);
                const tokyo = await readTrigger(harness, tokyoId);

                expect(newYork).toMatchObject({ nextTriggerAt: expected("America/New_York"), timezone: "Europe/Berlin" });
                expect(tokyo).toMatchObject({ nextTriggerAt: expected("Asia/Tokyo"), timezone: "Europe/Berlin" });
                expect(newYork.nextTriggerAt).not.toBe(tokyo.nextTriggerAt);
                expect(harness.scheduler.list().filter((job) => job.args.triggerId !== undefined)).toHaveLength(2);
            },
            { now: SWEEP_NOW },
        );
    });

    it("re-reads suspension and pause on a fresh sweep instead of keeping another sweep's answer", async () => {
        await withHarness(
            async (harness) => {
                const userId = await insertUser(harness);
                const botId = await insertBot(harness, userId);
                const firstId = await insertTrigger(harness, userId, { botId });
                const secondId = await insertTrigger(harness, userId, { botId });
                const ids = [firstId, secondId];
                const resetDue = async (): Promise<void> => {
                    await harness.run(async (ctx: any) => {
                        for (const id of ids) {
                            await ctx.db.patch("triggers", id, { nextTriggerAt: 1 });
                        }
                    });
                };

                await sweep(harness);
                expect(harness.scheduler.list().filter((job) => job.args.triggerId !== undefined)).toHaveLength(2);

                await harness.run(async (ctx: any) => await ctx.db.patch("user", userId, { banned: true }));
                await resetDue();
                await sweep(harness);

                for (const id of ids) {
                    expect(await readTrigger(harness, id)).toMatchObject({ enabled: true, lastError: CLOSED_REASON });
                }

                expect(harness.scheduler.list().filter((job) => job.args.triggerId !== undefined)).toHaveLength(2);

                await harness.run(async (ctx: any) => {
                    await ctx.db.patch("user", userId, { banned: false });
                    await ctx.db.patch("bots", botId, { pausedAt: 1 });
                });
                await resetDue();
                await sweep(harness);

                for (const id of ids) {
                    expect(await readTrigger(harness, id)).toMatchObject({ enabled: true, lastError: PAUSED_REASON });
                }

                expect(harness.scheduler.list().filter((job) => job.args.triggerId !== undefined)).toHaveLength(2);
            },
            { now: SWEEP_NOW },
        );
    });

    it("reads a bounded batch in order and schedules one follow-up while more than a batch is due", async () => {
        registerModule(registry, "triggers_functions", { getDueScheduleTriggers });

        const harness = lunoraTest(schema as never);

        try {
            const now = Date.now();
            const ids: string[] = [];

            for (let index = 0; index < TRIGGER_BATCH_SIZE + 2; index += 1) {
                ids.push(await insertTriggerRow(harness, scheduleRow(now - 60_000 + index)));
            }

            const due = await harness.run(async (ctx: any) => await ctx.runQuery(getDueScheduleTriggers, { now }));

            expect(due).toHaveLength(TRIGGER_BATCH_SIZE + 1);
            expect(due.map((trigger: any) => trigger._id)).toEqual(ids.slice(0, TRIGGER_BATCH_SIZE + 1));

            await harness.run(async (ctx: any) => await ctx.runMutation(checkDueTriggers, {}));

            const remaining = await harness.run(async (ctx: any) => await ctx.runQuery(getDueScheduleTriggers, { now }));

            expect(remaining.map((trigger: any) => trigger._id)).toEqual(ids.slice(TRIGGER_BATCH_SIZE));
            expect(executeJobs(harness)).toHaveLength(TRIGGER_BATCH_SIZE);
            expect(followUps(harness)).toHaveLength(1);
        } finally {
            harness.close();
        }
    });

    it("returns and processes a due schedule even when a batch of event triggers is due earlier", async () => {
        registerModule(registry, "triggers_functions", { getDueScheduleTriggers });

        const harness = lunoraTest(schema as never);

        try {
            const now = Date.now();

            for (let index = 0; index < TRIGGER_BATCH_SIZE + 1; index += 1) {
                await insertTriggerRow(harness, eventRow(now - 120_000 + index));
            }

            const scheduleId = await insertTriggerRow(harness, scheduleRow(now));

            const due = await harness.run(async (ctx: any) => await ctx.runQuery(getDueScheduleTriggers, { now }));

            expect(due.map((trigger: any) => trigger._id)).toEqual([scheduleId]);

            await harness.run(async (ctx: any) => await ctx.runMutation(checkDueTriggers, {}));

            const trigger = await harness.run(async (ctx: any) => await ctx.db.get("triggers", scheduleId));

            expect(trigger.nextTriggerAt).toBeGreaterThan(now);
            expect(executeJobs(harness).filter((job) => job.args.triggerId === scheduleId)).toHaveLength(1);
            expect(followUps(harness)).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("does not schedule a follow-up when exactly a batch is due", async () => {
        registerModule(registry, "triggers_functions", { getDueScheduleTriggers });

        const harness = lunoraTest(schema as never);

        try {
            const now = Date.now();

            for (let index = 0; index < TRIGGER_BATCH_SIZE; index += 1) {
                await insertTriggerRow(harness, scheduleRow(now - 60_000 + index));
            }

            await harness.run(async (ctx: any) => await ctx.runMutation(checkDueTriggers, {}));

            const remaining = await harness.run(async (ctx: any) => await ctx.runQuery(getDueScheduleTriggers, { now }));

            expect(remaining).toEqual([]);
            expect(executeJobs(harness)).toHaveLength(TRIGGER_BATCH_SIZE);
            expect(followUps(harness)).toHaveLength(0);
        } finally {
            harness.close();
        }
    });
});

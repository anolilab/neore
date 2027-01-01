/**
 * The user-facing usage and budget-alert actions: every gateway call is scoped
 * to the signed-in caller (never an id from the arguments), the usage window is
 * clamped to 1-90 days, and a rule is created under the caller's active
 * organization.
 *
 * The gateway client is replaced by recording fakes; the handlers run against a
 * hand-built action context.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_LENGTH } from "../lib/validators";

const gateway = vi.hoisted(() => {
    return {
        createNotificationRule: vi.fn(),
        deleteNotificationRule: vi.fn(),
        getUserUsageFromGateway: vi.fn(),
        listNotificationRules: vi.fn(),
    };
});

vi.mock("../chat/lib/gateway-client", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../chat/lib/gateway-client")>()), ...gateway };
});

const session = vi.hoisted(() => {
    return { current: undefined as unknown };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fake = async () => session.current;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: fake,
        getSessionUserForQuery: fake,
        getSessionUserForQueryLite: fake,
        getSessionUserWithAnonymous: fake,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const { createMyNotificationRule, deleteMyNotificationRule, getMyUsage, getMyUsageByDay, listMyNotificationRules } = await import("./usage-functions");

const CALLER = "user-caller";
const STRANGER = "user-stranger";

const sessionOf = (activeOrganization: { id: string; role: string } | null = null) => {
    return { activeOrganization, email: "c@example.com", id: CALLER, isAdmin: false, name: "C", userId: CALLER };
};

type Handler = (ctx: object, args: object) => Promise<unknown>;

const preferences = vi.fn();

const call = async (procedure: unknown, args: object): Promise<unknown> =>
    await (procedure as { handler: Handler }).handler(
        { auth: { getIdentity: async () => null, userId: CALLER }, db: {}, log: { event: vi.fn() }, runQuery: preferences },
        args,
    );

const rule = (overrides: object = {}) => {
    return {
        action: "notify",
        createdAt: "2026-01-01T00:00:00Z",
        id: "rule_1",
        isActive: true,
        lastTriggeredAt: null,
        metric: "daily_cost",
        modelFilter: null,
        name: "Budget",
        orgId: null,
        period: "day",
        threshold: 5,
        userId: CALLER,
        ...overrides,
    };
};

beforeEach(() => {
    for (const mock of Object.values(gateway)) {
        mock.mockReset();
    }

    session.current = sessionOf();
    preferences.mockReset().mockResolvedValue({});
    gateway.getUserUsageFromGateway.mockResolvedValue({
        byDayModel: [],
        byModel: {},
        dailyBreakdown: [],
        period: "30d",
        totalCompletionTokens: 0,
        totalCostMicrodollars: 0,
        totalPromptTokens: 0,
        totalRequests: 0,
    });
});

describe("getMyUsage", () => {
    it("reads the caller's usage and ignores any user id in the arguments", async () => {
        await call(getMyUsage, { days: 7, userId: STRANGER });

        expect(gateway.getUserUsageFromGateway).toHaveBeenCalledExactlyOnceWith(expect.anything(), CALLER, 7, expect.any(Array));
    });

    it("defaults to a 30-day window", async () => {
        await call(getMyUsage, {});

        expect(gateway.getUserUsageFromGateway.mock.calls[0]?.[2]).toBe(30);
    });

    it.each([
        [0, 1],
        [-5, 1],
        [1, 1],
        [90, 90],
        [91, 90],
        [10_000, 90],
        [7.9, 7],
    ])("clamps %d days to %d", async (days, expected) => {
        await call(getMyUsage, { days });

        expect(gateway.getUserUsageFromGateway.mock.calls[0]?.[2]).toBe(expected);
    });

    it("returns what the gateway answered", async () => {
        const usage = {
            byModel: { m: { cost: 1, requests: 1, tokens: 2 } },
            dailyBreakdown: [{ completionTokens: 1, costMicrodollars: 5, date: "2026-12-01", promptTokens: 1, requestCount: 1 }],
            period: "7d",
            totalCompletionTokens: 1,
            totalCostMicrodollars: 5,
            totalPromptTokens: 1,
            totalRequests: 1,
        };

        gateway.getUserUsageFromGateway.mockResolvedValue({ ...usage, byDayModel: [dayModel()] });

        await expect(call(getMyUsage, { days: 7 })).resolves.toEqual(usage);
    });
});

const dayModel = (overrides: object = {}) => {
    return { completionTokens: 1, costMicrodollars: 5, date: "2026-12-01", modelId: "m", promptTokens: 1, requestCount: 1, ...overrides };
};

describe("getMyUsageByDay", () => {
    it("reads the caller's usage and ignores any user id in the arguments", async () => {
        await call(getMyUsageByDay, { days: 7, userId: STRANGER });

        expect(gateway.getUserUsageFromGateway).toHaveBeenCalledExactlyOnceWith(expect.anything(), CALLER, 7, expect.any(Array));
    });

    it.each([
        [undefined, 30],
        [0, 1],
        [90, 90],
        [91, 90],
        [7.9, 7],
    ])("clamps %s days to %d", async (days, expected) => {
        await expect(call(getMyUsageByDay, { days })).resolves.toMatchObject({ days: expected });
        expect(gateway.getUserUsageFromGateway.mock.calls[0]?.[2]).toBe(expected);
    });

    it("returns the rows per day and model, and what the days before them used", async () => {
        const rows = [dayModel(), dayModel({ costMicrodollars: 7, modelId: "n" })];
        const earlier = [dayModel({ costMicrodollars: 40, date: "before" }), dayModel({ costMicrodollars: 2, date: "before", modelId: "n" })];

        gateway.getUserUsageFromGateway.mockResolvedValue({ byDayModel: [...rows, ...earlier], byModel: {} });

        await expect(call(getMyUsageByDay, { days: 7 })).resolves.toEqual({
            before: { costMicrodollars: 42, tokens: 4 },
            days: 7,
            rows,
            today: expect.any(String),
        });
    });

    it("compares with nothing when the days before are no longer kept", async () => {
        await expect(call(getMyUsageByDay, { days: 90 })).resolves.toEqual({ days: 90, rows: [], today: expect.any(String) });
        expect(gateway.getUserUsageFromGateway.mock.calls[0]?.[3]).toHaveLength(90);
    });
});

describe("the days of both reads", () => {
    it.each([
        ["getMyUsage", getMyUsage],
        ["getMyUsageByDay", getMyUsageByDay],
    ])("%s cuts them in the caller's own time zone", async (_name, procedure) => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 29, 20, 30) });
        preferences.mockResolvedValue({ timezone: "Asia/Tokyo" });

        try {
            await call(procedure, { days: 2 });
        } finally {
            vi.useRealTimers();
        }

        // 20:30 UTC is 05:30 the next morning in Tokyo.
        expect(gateway.getUserUsageFromGateway.mock.calls[0]?.[3].slice(0, 2)).toEqual([
            { from: Date.UTC(2026, 11, 28, 15), name: "2026-12-29", to: Date.UTC(2026, 11, 29, 15) },
            { from: Date.UTC(2026, 11, 29, 15), name: "2026-12-30", to: Date.UTC(2026, 11, 30, 15) },
        ]);
        expect(preferences).toHaveBeenCalledExactlyOnceWith(expect.anything(), { userId: CALLER });
    });

    it("getMyUsageByDay names the day it ends with", async () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 29, 20, 30) });
        preferences.mockResolvedValue({ timezone: "Asia/Tokyo" });

        try {
            await expect(call(getMyUsageByDay, { days: 2 })).resolves.toMatchObject({ today: "2026-12-30" });
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("listMyNotificationRules", () => {
    it("lists the caller's rules only", async () => {
        gateway.listNotificationRules.mockResolvedValue([rule()]);

        await expect(call(listMyNotificationRules, { userId: STRANGER })).resolves.toEqual([rule()]);

        expect(gateway.listNotificationRules).toHaveBeenCalledExactlyOnceWith(expect.anything(), CALLER);
    });
});

describe("createMyNotificationRule", () => {
    beforeEach(() => {
        gateway.createNotificationRule.mockResolvedValue(rule());
    });

    it("creates the rule for the caller with the documented defaults", async () => {
        await call(createMyNotificationRule, { metric: "daily_cost", name: "Budget", threshold: 5 });

        expect(gateway.createNotificationRule).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
            action: "notify",
            metric: "daily_cost",
            modelFilter: undefined,
            name: "Budget",
            orgId: undefined,
            period: "day",
            threshold: 5,
            userId: CALLER,
        });
    });

    it("scopes the rule to the caller's active organization, never one from the arguments", async () => {
        session.current = sessionOf({ id: "org-1", role: "member" });

        await call(createMyNotificationRule, { metric: "request_count", name: "Volume", orgId: "org-other", period: "hour", threshold: 100, userId: STRANGER });

        expect(gateway.createNotificationRule).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            expect.objectContaining({ orgId: "org-1", period: "hour", userId: CALLER }),
        );
    });

    it("keeps the action and model filter it was given", async () => {
        await call(createMyNotificationRule, { action: "notify_and_block", metric: "token_count", modelFilter: "gpt", name: "Cap", threshold: 1 });

        expect(gateway.createNotificationRule).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            expect.objectContaining({ action: "notify_and_block", modelFilter: "gpt" }),
        );
    });
});

describe("deleteMyNotificationRule", () => {
    it("deletes the rule as the caller, so the gateway can refuse another user's", async () => {
        await expect(call(deleteMyNotificationRule, { ruleId: "rule_1", userId: STRANGER })).resolves.toBeNull();

        expect(gateway.deleteNotificationRule).toHaveBeenCalledExactlyOnceWith(expect.anything(), "rule_1", CALLER);
    });

    it("surfaces a gateway refusal instead of reporting success", async () => {
        gateway.deleteNotificationRule.mockRejectedValue(new Error("not found"));

        await expect(call(deleteMyNotificationRule, { ruleId: "rule_9" })).rejects.toThrow("not found");
    });
});

describe("input bounds", () => {
    const argsOf = (procedure: unknown) => (procedure as { args: Record<string, { parse: (value: unknown) => unknown }> }).args;

    it("refuses an over-long rule id, name and model filter", () => {
        expect(() => argsOf(deleteMyNotificationRule).ruleId!.parse("x".repeat(MAX_LENGTH.id + 1))).toThrow();
        expect(() => argsOf(createMyNotificationRule).name!.parse("x".repeat(MAX_LENGTH.short + 1))).toThrow();
        expect(() => argsOf(createMyNotificationRule).modelFilter!.parse("x".repeat(MAX_LENGTH.long + 1))).toThrow();
    });

    it("refuses an unknown metric, period and action", () => {
        expect(() => argsOf(createMyNotificationRule).metric!.parse("gpu_hours")).toThrow();
        expect(() => argsOf(createMyNotificationRule).period!.parse("year")).toThrow();
        expect(() => argsOf(createMyNotificationRule).action!.parse("shutdown")).toThrow();
    });
});

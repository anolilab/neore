/**
 * The organization policy on a run's reads of managed settings, against the real schema: what a lock does to a value the
 * person stored before it was set, what a default fills, which way an unreadable policy fails, and that a personal run
 * reads no policy at all. The three readers covered are the ones the run paths share: the person's preferences
 * (`getUserPreferencesQuery`), the low-risk quick check (`getLowRiskApprovalContext`) and idle summaries (`summariesOptedIn`).
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getUserPreferencesQuery } from "../functions";
import { summariesOptedIn } from "../../agent/thread-summaries";
import { getLowRiskApprovalContext } from "../../chat/tool-permissions";
import { isMemoryEnabled } from "../../memory/functions";
import { compareStrings } from "../../lib/collections";
import schema from "../../schema";
import { NO_RUN_POLICY, readRunPolicy, runSetting, SAFE_VALUE } from "./run-settings";
import { MANAGED_SETTINGS } from "./organization-policy";
import type { ManagedSettingKey } from "./organization-policy";

const logged = vi.hoisted(() => {
    return { errors: [] as unknown[][] };
});

vi.mock("../../lib/logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../lib/logger")>();

    return {
        ...original,
        logger: {
            ...original.logger,
            scope: () => {
                return {
                    debug: () => undefined,
                    error: (...args: unknown[]) => {
                        logged.errors.push(args);
                    },
                    info: () => undefined,
                    warn: () => undefined,
                };
            },
        },
    };
});

const USER = "run-user";
const ORG = "org-1";

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;

const policy = (settings: Record<string, { locked: boolean; value: boolean }>): string => JSON.stringify({ schemaVersion: 1, settings });

const setPolicy = async (document: string, organizationId = ORG): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organizationPolicies", { document, organizationId, revision: 1, schemaVersion: 1, updatedAt: 1 });
    });
};

const setUserSettings = async (fields: Record<string, unknown>): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("userSettings", { userId: USER, ...fields });
    });
};

const preferences = async (organizationId?: string) =>
    await run(async (ctx) => await ctx.runQuery(getUserPreferencesQuery, { ...(organizationId && { organizationId }), userId: USER }));

beforeEach(() => {
    harness = lunoraTest(schema as never);
    logged.errors = [];
});

describe("runSetting", () => {
    it("has a safe value for every managed setting", () => {
        expect(Object.keys(SAFE_VALUE).toSorted(compareStrings)).toEqual(Object.keys(MANAGED_SETTINGS).toSorted(compareStrings));
    });

    it.each(Object.keys(MANAGED_SETTINGS) as ManagedSettingKey[])("reads %s as its safe value when it is locked and the policy cannot be read", (key) => {
        expect(runSetting(key, true, { kind: "unreadable", locked: new Set([key]) })).toBe(SAFE_VALUE[key]);
        expect(runSetting(key, undefined, { kind: "unreadable", locked: "all" })).toBe(SAFE_VALUE[key]);
    });

    it("keeps the person's value for a default, and for a key the unreadable policy never locked", () => {
        expect(runSetting("memoryEnabled", true, { kind: "unreadable", locked: new Set(["threadSummariesEnabled"]) })).toBe(true);
        expect(runSetting("memoryEnabled", undefined, { kind: "unreadable", locked: new Set() })).toBeUndefined();
        expect(runSetting("memoryEnabled", true, NO_RUN_POLICY)).toBe(true);
    });
});

describe("readRunPolicy", () => {
    it("reads nothing for a run with no organization", async () => {
        const findFirst = vi.fn();

        expect(await readRunPolicy({ db: { organizationPolicies: { findFirst } } } as never, null)).toBe(NO_RUN_POLICY);
        expect(await readRunPolicy({ db: { organizationPolicies: { findFirst } } } as never, undefined)).toBe(NO_RUN_POLICY);
        expect(findFirst).not.toHaveBeenCalled();
    });

    it("reads the policy from the primary", async () => {
        const findFirst = vi.fn(async () => null);

        await readRunPolicy({ db: { organizationPolicies: { findFirst } } } as never, ORG);

        expect(findFirst).toHaveBeenCalledWith({ consistency: "primary", where: { organizationId: ORG } });
    });

    it("keeps what an unparseable document still says is locked, and treats the rest as unlocked", async () => {
        const read = async (document: string) =>
            await readRunPolicy(
                {
                    db: {
                        organizationPolicies: {
                            findFirst: async () => {
                                return { document };
                            },
                        },
                    },
                } as never,
                ORG,
            );

        // JSON the strict parser refuses (a later schema version): the locked entries are still readable.
        expect(
            await read('{"schemaVersion":2,"settings":{"memoryEnabled":{"locked":true,"value":true},"threadSummariesEnabled":{"locked":false,"value":true}}}'),
        ).toEqual({
            kind: "unreadable",
            locked: new Set(["memoryEnabled"]),
        });
        expect(await read('{"schemaVersion":2}')).toEqual({ kind: "unreadable", locked: new Set() });
        // Nothing usable: every key counts as locked.
        expect(await read("{ not json")).toEqual({ kind: "unreadable", locked: "all" });
        expect(await read('{"settings":[]}')).toEqual({ kind: "unreadable", locked: "all" });
    });

    it("treats a failed read as locked for every key", async () => {
        const failing = {
            db: {
                organizationPolicies: {
                    findFirst: async () => {
                        throw new Error("d1 down");
                    },
                },
            },
        } as never;

        expect(await readRunPolicy(failing, ORG)).toEqual({ kind: "unreadable", locked: "all" });
    });
});

describe("getUserPreferencesQuery with the run's organization", () => {
    it("lets a lock override a value stored before the policy was set", async () => {
        await setUserSettings({ memoryEnabled: true, resumeInterruptedRuns: true, threadSummariesEnabled: true });
        await setPolicy(
            policy({
                memoryEnabled: { locked: true, value: false },
                resumeInterruptedRuns: { locked: true, value: false },
                threadSummariesEnabled: { locked: true, value: false },
            }),
        );

        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: false });
        // Without the organization (a personal run) the stored values stand: the policy is the organization's space only.
        expect(await preferences()).toMatchObject({ memoryEnabled: true, resumeInterruptedRuns: true, threadSummariesEnabled: true });
    });

    it("lets a lock switch on what the person never chose, and applies a default only where nothing is stored", async () => {
        await setUserSettings({ memoryEnabled: false });
        await setPolicy(
            policy({
                memoryEnabled: { locked: false, value: true },
                resumeInterruptedRuns: { locked: false, value: false },
                threadSummariesEnabled: { locked: true, value: true },
            }),
        );

        expect(await preferences(ORG)).toMatchObject({
            // Stored false beats the default true.
            memoryEnabled: false,
            // Nothing stored: the default applies, over the absent-means-on reading.
            resumeInterruptedRuns: false,
            // Locked on, nothing stored.
            threadSummariesEnabled: true,
        });

        const personal = await preferences();

        expect(personal).toMatchObject({ memoryEnabled: false, threadSummariesEnabled: false });
        // Absent still reads as on (the key is left out), as it did before the policy existed.
        expect(personal.resumeInterruptedRuns).toBeUndefined();
    });

    it("reads no policy for a personal run", async () => {
        await setUserSettings({ memoryEnabled: true });
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }), "org-other");

        expect(await preferences()).toMatchObject({ memoryEnabled: true });
        // A policy of another organization never reaches this run.
        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: true });
    });

    it("fails a locked setting closed and a default open when the stored policy cannot be read", async () => {
        await setUserSettings({ memoryEnabled: true, threadSummariesEnabled: true });
        // Unparseable to the strict parser (a later schema version), but still marks memory locked and summaries a default.
        await setPolicy(
            '{"schemaVersion":2,"settings":{"memoryEnabled":{"locked":true,"value":true},"threadSummariesEnabled":{"locked":false,"value":false}}}',
        );

        expect(await preferences(ORG)).toMatchObject({
            // Locked: the safe value, though the person stored true and the policy's own value was true.
            memoryEnabled: false,
            // A default: not applied, the person's value stands.
            threadSummariesEnabled: true,
        });
        expect(logged.errors).not.toHaveLength(0);
    });

    it("fails every setting closed when nothing of the stored policy can be read", async () => {
        await setUserSettings({ memoryEnabled: true, threadSummariesEnabled: true });
        await setPolicy("{ not json");

        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: false });
    });
});

describe("the low-risk quick check under a policy", () => {
    const threadIn = async (organizationId?: string): Promise<unknown> =>
        await run(async (ctx) => await ctx.db.insert("threads", { title: "t", userId: USER, ...(organizationId && { organizationId }) }));
    const allowed = async (threadId: unknown): Promise<boolean> =>
        await run(async (ctx) => await ctx.runQuery(getLowRiskApprovalContext, { threadId, userId: USER }));
    const setOptIn = async (autoApproveLowRisk: boolean): Promise<void> => {
        await run(async (ctx) => {
            await ctx.db.insert("aiUserPreferences", { autoApproveLowRisk, userId: USER });
        });
    };

    it("is switched off by a lock over a stored opt-in, in the organization's thread only", async () => {
        await setOptIn(true);
        await setPolicy(policy({ autoApproveLowRisk: { locked: true, value: false } }));

        expect(await allowed(await threadIn(ORG))).toBe(false);
        expect(await allowed(await threadIn())).toBe(true);
    });

    it("is switched on by a default the person never set, and stays off for one who chose off", async () => {
        await setPolicy(policy({ autoApproveLowRisk: { locked: false, value: true } }));

        expect(await allowed(await threadIn(ORG))).toBe(true);

        await setOptIn(false);

        expect(await allowed(await threadIn(ORG))).toBe(false);
    });

    it("fails a locked opt-in closed when the policy cannot be read", async () => {
        await setOptIn(true);
        await setPolicy("{ not json");

        expect(await allowed(await threadIn(ORG))).toBe(false);
        expect(await allowed(await threadIn())).toBe(true);
    });
});

describe(summariesOptedIn, () => {
    const optedIn = async (organizationId?: string): Promise<boolean> =>
        await run(async (ctx) => {
            const id = await ctx.db.insert("threads", { title: "t", userId: USER, ...(organizationId && { organizationId }) });

            return await summariesOptedIn(ctx, await ctx.db.get("threads", id));
        });

    it("follows a lock over a stored opt-in in the organization's thread, not in a personal one", async () => {
        await setUserSettings({ threadSummariesEnabled: true });
        await setPolicy(policy({ threadSummariesEnabled: { locked: true, value: false } }));

        expect(await optedIn(ORG)).toBe(false);
        expect(await optedIn()).toBe(true);
    });
});

describe("the memory gates a run re-checks downstream", () => {
    const memoryOn = async (args: { organizationId?: string; threadId?: unknown }): Promise<boolean> =>
        await run(async (ctx) => await ctx.runQuery(isMemoryEnabled, { ...args, userId: USER }));
    const threadIn = async (organizationId?: string): Promise<unknown> =>
        await run(async (ctx) => await ctx.db.insert("threads", { title: "t", userId: USER, ...(organizationId && { organizationId }) }));

    it("is on for a run the organization switches on, though the person stored nothing", async () => {
        await setPolicy(policy({ memoryEnabled: { locked: true, value: true } }));

        expect(await memoryOn({ organizationId: ORG })).toBe(true);
        expect(await memoryOn({ threadId: await threadIn(ORG) })).toBe(true);
        // The person's own space reads no policy.
        expect(await memoryOn({})).toBe(false);
        expect(await memoryOn({ threadId: await threadIn() })).toBe(false);
    });

    it("is off for a run the organization locks off, though the person stored on", async () => {
        await setUserSettings({ memoryEnabled: true });
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        expect(await memoryOn({ organizationId: ORG })).toBe(false);
        expect(await memoryOn({ threadId: await threadIn(ORG) })).toBe(false);
        expect(await memoryOn({})).toBe(true);
    });

    it("fails a locked memory setting closed when the policy cannot be read", async () => {
        await setUserSettings({ memoryEnabled: true });
        await setPolicy("{ not json");

        expect(await memoryOn({ organizationId: ORG })).toBe(false);
    });
});

/**
 * The organization policy on a run's reads of managed settings, against the real schema: what a lock does to a value the
 * person stored before it was set, what a default fills, which way an unreadable policy fails, the one space every reader
 * resolves (a stamped thread, an unstamped thread under an organization session, a personal run) and the per-user jobs.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getManagedPreferencesQuery, getUserPreferencesQuery } from "../functions";
import { summariesOptedIn } from "../../agent/thread-summaries";
import { getLowRiskApprovalContext } from "../../chat/tool-permissions";
import { isMemoryEnabled, readMemoryEnabled } from "../../memory/functions";
import { isCaptureAllowed } from "../../skills/learned-capture";
import { readRunProcedure } from "../../skills/learned-run";
import { compareStrings } from "../../lib/collections";
import schema from "../../schema";
import { modelListOf, NO_RUN_POLICY, readRunPolicy, runSetting, SAFE_VALUE } from "./run-settings";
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

const setPolicy = async (document: string, organizationId = ORG, member = true): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organizationPolicies", { document, organizationId, revision: 1, schemaVersion: 1, updatedAt: 1 });

        if (member) {
            await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: USER });
        }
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
    it.each(Object.keys(MANAGED_SETTINGS) as ManagedSettingKey[])(
        "reads %s as its safe value when the lookup failed outright, since no lock can be ruled out",
        (key) => {
            expect(runSetting(key, true, { failed: true, kind: "unreadable", locked: new Set() })).toBe(SAFE_VALUE[key]);
        },
    );

    it("has a safe value for every managed setting", () => {
        expect(Object.keys(SAFE_VALUE).toSorted(compareStrings)).toEqual(Object.keys(MANAGED_SETTINGS).toSorted(compareStrings));
    });

    it.each(Object.keys(MANAGED_SETTINGS) as ManagedSettingKey[])("reads %s as its safe value when it is a known lock and the policy cannot be read", (key) => {
        expect(runSetting(key, true, { kind: "unreadable", locked: new Set([key]) })).toBe(SAFE_VALUE[key]);
        expect(runSetting(key, undefined, { kind: "unreadable", locked: new Set([key]) })).toBe(SAFE_VALUE[key]);
    });

    it("keeps the person's value, and applies no default, for a setting with no known lock", () => {
        expect(runSetting("memoryEnabled", true, { kind: "unreadable", locked: new Set(["threadSummariesEnabled"]) })).toBe(true);
        expect(runSetting("memoryEnabled", undefined, { kind: "unreadable", locked: new Set() })).toBeUndefined();
        expect(runSetting("memoryEnabled", true, NO_RUN_POLICY)).toBe(true);
    });
});

describe("readRunPolicy", () => {
    const policyRow = (
        read: () => Promise<unknown>,
        member: () => Promise<unknown> = async () => {
            return { _id: "member-1" };
        },
    ) => ({ db: { member: { findFirst: member }, organizationPolicies: { findFirst: read } } }) as never;

    it("reads nothing for a run with no organization, and the policy from the primary otherwise", async () => {
        const findFirst = vi.fn(async () => null);

        expect(await readRunPolicy(policyRow(findFirst), USER, null)).toBe(NO_RUN_POLICY);
        expect(await readRunPolicy(policyRow(findFirst), USER, undefined)).toBe(NO_RUN_POLICY);
        expect(findFirst).not.toHaveBeenCalled();

        await readRunPolicy(policyRow(findFirst), USER, ORG);

        expect(findFirst).toHaveBeenCalledWith({ consistency: "primary", where: { organizationId: ORG } });
    });

    it("keeps the locks a document the strict parser refuses still states, and knows none when it states none", async () => {
        const read = async (document: string) =>
            await readRunPolicy(
                policyRow(async () => {
                    return { document };
                }),
                USER,
                ORG,
            );

        expect(
            await read('{"schemaVersion":2,"settings":{"memoryEnabled":{"locked":true,"value":true},"threadSummariesEnabled":{"locked":false,"value":true}}}'),
        ).toEqual({ kind: "unreadable", locked: new Set(["memoryEnabled"]) });

        // A repeated key keeps only its last entry, which may have replaced a locked one: every managed setting then counts as locked.
        expect(
            await read('{"schemaVersion":2,"settings":{"memoryEnabled":{"locked":true,"value":true},"memoryEnabled":{"locked":false,"value":true}}}'),
        ).toEqual({
            kind: "unreadable",
            locked: new Set(Object.keys(MANAGED_SETTINGS)),
        });

        // A key spelled with an escape may repeat a name the text search cannot see: the document counts as ambiguous.
        expect(
            await read(
                String.raw`{"schemaVersion":2,"settings":{"memoryEnabled":{"locked":true,"value":false},"memory\u0045nabled":{"locked":false,"value":true}}}`,
            ),
        ).toEqual({
            kind: "unreadable",
            locked: new Set(Object.keys(MANAGED_SETTINGS)),
        });
        // A setting's name as a value, not as a repeated key, is no sign of an ambiguous lock.
        expect(await read('{"schemaVersion":2,"note":"memoryEnabled","settings":{"threadSummariesEnabled":{"locked":true,"value":false}}}')).toEqual({
            kind: "unreadable",
            locked: new Set(["threadSummariesEnabled"]),
        });

        for (const document of ["{ not json", '{"schemaVersion":2}', '{"settings":[]}', "null"]) {
            expect(await read(document)).toEqual({ kind: "unreadable", locked: new Set() });
        }
    });

    it("knows no lock when the read fails", async () => {
        const failing = policyRow(async () => {
            throw new Error("d1 down");
        });

        expect(await readRunPolicy(failing, USER, ORG)).toEqual({ failed: true, kind: "unreadable", locked: new Set() });
    });
});

describe("a person who left the organization", () => {
    it("is in no policy, and a policy that cannot tell whether they belong still applies", async () => {
        const policyDocument = policy({ memoryEnabled: { locked: true, value: true } });
        const present = vi.fn(async () => {
            return { document: policyDocument };
        });
        const memberRead = (member: () => Promise<unknown>) =>
            ({ db: { member: { findFirst: member }, organizationPolicies: { findFirst: present } } }) as never;

        expect(
            await readRunPolicy(
                memberRead(async () => null),
                USER,
                ORG,
            ),
        ).toBe(NO_RUN_POLICY);
        // A former member is in no policy even when the policy read itself fails.
        expect(
            await readRunPolicy(
                {
                    db: {
                        member: { findFirst: async () => null },
                        organizationPolicies: {
                            findFirst: async () => {
                                throw new Error("d1 down");
                            },
                        },
                    },
                } as never,
                USER,
                ORG,
            ),
        ).toBe(NO_RUN_POLICY);
        expect(
            await readRunPolicy(
                memberRead(async () => {
                    return { _id: "member-1" };
                }),
                USER,
                ORG,
            ),
        ).toMatchObject({ kind: "policy" });
        expect(
            await readRunPolicy(
                memberRead(async () => {
                    throw new Error("d1 down");
                }),
                USER,
                ORG,
            ),
        ).toMatchObject({ kind: "policy" });
    });

    it("does not lift the locks for a collaborator outside the organization, whose turn reads the owner's chat", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { organizationId: ORG, status: "regular", title: "Filed", userId: USER }));

        await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, userId: "collaborator" }));
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        const read = await run(async (ctx) => await ctx.runQuery(getUserPreferencesQuery, { threadId, userId: "collaborator" }));

        expect(read).toMatchObject({ memoryEnabled: false });
    });

    it("does not let an organization default fill a collaborator's setting whose row lives on their own shard", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { organizationId: ORG, status: "regular", title: "Filed", userId: USER }));

        // The collaborator's row (memory off) is on another shard: this one holds none for them.
        await setPolicy(
            policy({
                memoryEnabled: { locked: false, value: true },
                resumeInterruptedRuns: { locked: true, value: false },
                threadSummariesEnabled: { locked: false, value: true },
            }),
        );

        const read = async (userId: string) => await run(async (ctx) => await ctx.runQuery(getUserPreferencesQuery, { threadId, userId }));

        // The owner's own row is here, so the default fills what the owner never chose.
        expect(await read(USER)).toMatchObject({ memoryEnabled: true, threadSummariesEnabled: true });
        // The collaborator's choice is unknown: no default, the lock still holds.
        expect(await read("collaborator")).toMatchObject({ memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: false });
    });

    it("takes the thread owner's membership from the caller when the read runs where the thread cannot be read", async () => {
        await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, userId: "collaborator" }));
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        const read = async (policyUserId?: string) =>
            await run(
                async (ctx) =>
                    await ctx.runQuery(getUserPreferencesQuery, { organizationId: ORG, ...(policyUserId && { policyUserId }), userId: "collaborator" }),
            );

        expect(await read()).toMatchObject({ memoryEnabled: true });
        expect(await read(USER)).toMatchObject({ memoryEnabled: false });
    });

    it("holds the memory lock for an extraction job on the sender's shard when the job carries the thread's owner", async () => {
        await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, userId: "collaborator" }));
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        const enabled = async (policyUserId?: string) =>
            await run(
                async (ctx) => await ctx.runQuery(isMemoryEnabled, { organizationId: ORG, ...(policyUserId && { policyUserId }), userId: "collaborator" }),
            );

        expect(await enabled()).toBe(true);
        expect(await enabled(USER)).toBe(false);
    });

    it("keeps their own value for a chat still filed under it", async () => {
        await setUserSettings({ memoryEnabled: false });
        await setPolicy(policy({ memoryEnabled: { locked: true, value: true } }), ORG, false);

        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: false });
    });
});

describe("getUserPreferencesQuery with the run's organization", () => {
    it("lets a lock override a value stored before the policy was set, and only in the organization's space", async () => {
        await setUserSettings({ memoryEnabled: true, resumeInterruptedRuns: true, threadSummariesEnabled: true });
        await setPolicy(
            policy({
                memoryEnabled: { locked: true, value: false },
                resumeInterruptedRuns: { locked: true, value: false },
                threadSummariesEnabled: { locked: true, value: false },
            }),
        );

        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: false });
        expect(await preferences()).toMatchObject({ memoryEnabled: true, resumeInterruptedRuns: true, threadSummariesEnabled: true });
        // A policy of another organization never reaches this run.
        expect(await preferences("org-other")).toMatchObject({ memoryEnabled: true });
    });

    // A continuation after an approval knows the thread, not which session the person sent it from.
    it("reads a thread's own organization when the continuation names the thread, whatever organization the run started in", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { organizationId: ORG, status: "regular", title: "Filed", userId: USER }));

        await setUserSettings({ memoryEnabled: true });
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        const read = async (organizationId?: string) =>
            await run(async (ctx) => await ctx.runQuery(getUserPreferencesQuery, { ...(organizationId && { organizationId }), threadId, userId: USER }));

        expect(await read()).toMatchObject({ memoryEnabled: false });
        expect(await read("org-other")).toMatchObject({ memoryEnabled: false });
    });

    it("applies a default only where nothing is stored, and a lock over what the person never chose", async () => {
        await setUserSettings({ memoryEnabled: false });
        await setPolicy(
            policy({
                memoryEnabled: { locked: false, value: true },
                resumeInterruptedRuns: { locked: false, value: false },
                threadSummariesEnabled: { locked: true, value: true },
            }),
        );

        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: true });

        const personal = await preferences();

        expect(personal).toMatchObject({ memoryEnabled: false, threadSummariesEnabled: false });
        // Absent still reads as on (the key is left out), as it did before the policy existed.
        expect(personal.resumeInterruptedRuns).toBeUndefined();
    });

    it("fails only the locks it can still read closed, and applies no default, when the policy no longer parses", async () => {
        await setUserSettings({ memoryEnabled: true, threadSummariesEnabled: true });
        await setPolicy(
            '{"schemaVersion":2,"settings":{"memoryEnabled":{"locked":true,"value":true},"threadSummariesEnabled":{"locked":false,"value":false}}}',
        );

        // The lock: its safe value, though the person stored true. The default: not applied, the person's value stands.
        expect(await preferences(ORG)).toMatchObject({ memoryEnabled: false, threadSummariesEnabled: true });
        expect(logged.errors).not.toHaveLength(0);
    });

    it("keeps every stored value when nothing of the policy can be read", async () => {
        await setUserSettings({ memoryEnabled: true, threadSummariesEnabled: true });
        await setPolicy("{ not json");

        const read = await preferences(ORG);

        expect(read).toMatchObject({ memoryEnabled: true, threadSummariesEnabled: true });
        expect(read.resumeInterruptedRuns).toBeUndefined();
    });
});

/**
 * The readers that look a thread up themselves (the quick check, idle summaries, the memory gate). Each one reads a managed
 * setting `key`, seeded as `stored` by `seed`, for a thread and the organization the run started in.
 */
const READERS = [
    {
        key: "autoApproveLowRisk",
        read: async (threadId: unknown, organizationId?: string) =>
            await run(async (ctx) => await ctx.runQuery(getLowRiskApprovalContext, { ...(organizationId && { organizationId }), threadId, userId: USER })),
        seed: async (stored: boolean) => {
            await run(async (ctx) => {
                await ctx.db.insert("aiUserPreferences", { autoApproveLowRisk: stored, userId: USER });
            });
        },
    },
    {
        key: "threadSummariesEnabled",
        read: async (threadId: unknown, organizationId?: string) =>
            await run(async (ctx) => await summariesOptedIn(ctx, await ctx.db.get("threads", threadId), organizationId)),
        seed: async (stored: boolean) => await setUserSettings({ threadSummariesEnabled: stored }),
    },
    {
        key: "memoryEnabled",
        read: async (threadId: unknown, organizationId?: string) =>
            await run(async (ctx) => await ctx.runQuery(isMemoryEnabled, { ...(organizationId && { organizationId }), threadId, userId: USER })),
        seed: async (stored: boolean) => await setUserSettings({ memoryEnabled: stored }),
    },
];

describe.each(READERS)("the one space the $key reader resolves", ({ key, read, seed }) => {
    const threadIn = async (organizationId?: string): Promise<unknown> =>
        await run(async (ctx) => await ctx.db.insert("threads", { title: "t", userId: USER, ...(organizationId && { organizationId }) }));

    it("holds a lock over a stored value for a stamped thread, and for an unstamped one under an organization session", async () => {
        await seed(true);
        await setPolicy(policy({ [key]: { locked: true, value: false } }));

        expect(await read(await threadIn(ORG))).toBe(false);
        expect(await read(await threadIn(), ORG)).toBe(false);
        // The thread's own organization comes first: a session in another organization does not move it.
        expect(await read(await threadIn(ORG), "org-other")).toBe(false);
        // A personal run, with no organization anywhere, reads no policy.
        expect(await read(await threadIn())).toBe(true);
    });

    it("applies a default to what nothing stored, in the same spaces", async () => {
        await setPolicy(policy({ [key]: { locked: false, value: true } }));

        expect(await read(await threadIn(ORG))).toBe(true);
        expect(await read(await threadIn(), ORG)).toBe(true);
        expect(await read(await threadIn())).toBe(false);
    });

    it("fails a lock it can still read closed and keeps the stored value when it can read none", async () => {
        await seed(true);
        await setPolicy(`{"schemaVersion":2,"settings":{"${key}":{"locked":true,"value":true}}}`, ORG);
        await setPolicy("{ not json", "org-junk");

        expect(await read(await threadIn(ORG))).toBe(false);
        expect(await read(await threadIn("org-junk"))).toBe(true);
    });
});

describe("the learned procedures, which need memory on", () => {
    const threadIn = async (organizationId?: string): Promise<unknown> =>
        await run(async (ctx) => await ctx.db.insert("threads", { title: "t", userId: USER, ...(organizationId && { organizationId }) }));
    const capture = async (threadId: unknown, organizationId?: string): Promise<boolean> =>
        await run(async (ctx) => await ctx.runQuery(isCaptureAllowed, { now: Date.now(), ...(organizationId && { organizationId }), threadId, userId: USER }));
    const readProcedure = async (threadId: unknown, organizationId?: string): Promise<boolean> =>
        await run(async (ctx) => {
            const procedureId = await ctx.db.insert("learnedSkills", {
                createdAt: 1,
                lastUsedAt: 1,
                source: { at: 1, threadId },
                status: "active",
                steps: "steps",
                title: "title",
                updatedAt: 1,
                useCount: 0,
                userId: USER,
                version: 1,
                whenToUse: "when",
            });
            const read = await ctx.runQuery(readRunProcedure, {
                ...(organizationId && { organizationId }),
                procedureId,
                scopes: [{ botId: null, projectId: null }],
                threadId,
                userId: USER,
            });

            return read.ok;
        });

    it.each([
        ["a capture", capture],
        ["a read of the steps", readProcedure],
    ])("holds a memory lock for %s in a stamped thread and in an unstamped one under an organization session", async (_name, read) => {
        await setUserSettings({ learnedSkillsEnabled: true, memoryEnabled: true });
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        expect(await read(await threadIn(ORG))).toBe(false);
        expect(await read(await threadIn(), ORG)).toBe(false);
        expect(await read(await threadIn())).toBe(true);
    });
});

describe("the per-user jobs", () => {
    it("run in no organization's space: a lock of an organization the person belongs to does not reach them", async () => {
        await setUserSettings({ dailyBriefEnabled: true, memoryEnabled: true });
        await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

        expect(await run(async (ctx) => await readMemoryEnabled(ctx, USER))).toBe(true);
    });
});

describe("a stored policy that still carries the retired dailyBriefEnabled", () => {
    const stored = JSON.stringify({
        models: { allowed: ["model-a"] },
        schemaVersion: 1,
        settings: { dailyBriefEnabled: { locked: true, value: false }, memoryEnabled: { locked: true, value: false } },
    });

    const readStored = async (document: string) => {
        const member = async () => {
            return { _id: "m" };
        };
        const policyRead = async () => {
            return { document };
        };
        const context = { db: { member: { findFirst: member }, organizationPolicies: { findFirst: policyRead } } } as never;

        return await readRunPolicy(context, USER, ORG);
    };

    it("reads as a policy, keeping its other locks and its model list", async () => {
        const read = await readStored(stored);

        expect(read.kind).toBe("policy");
        expect(runSetting("memoryEnabled", true, read)).toBe(false);
        expect(modelListOf(read)).toEqual({ allowed: ["model-a"], kind: "list" });
    });

    it("is not unreadable when only the retired entry is malformed", async () => {
        const read = await readStored(JSON.stringify({ models: { allowed: ["model-a"] }, schemaVersion: 1, settings: { dailyBriefEnabled: "off" } }));

        expect(read.kind).toBe("policy");
        expect(modelListOf(read)).toEqual({ allowed: ["model-a"], kind: "list" });
    });
});

const MANAGED_KEYS: ReadonlySet<string> = new Set(["memoryEnabled", "resumeInterruptedRuns", "threadSummariesEnabled"]);

describe("the narrow read of the managed settings", () => {
    const THREAD_SETUP = async () =>
        await run(async (ctx) => await ctx.db.insert("threads", { organizationId: ORG, status: "regular", title: "Filed", userId: USER }));

    // Each scenario seeds what the stored settings and the policy are, and names the arguments both queries are asked with.
    const scenarios: [string, () => Promise<Record<string, unknown>>][] = [
        [
            "a lock over what the person stored",
            async () => {
                await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, threadSummariesEnabled: true, userId: USER }));
                await setPolicy(policy({ memoryEnabled: { locked: true, value: false }, threadSummariesEnabled: { locked: true, value: false } }));

                return { organizationId: ORG, userId: USER };
            },
        ],
        [
            "a default for what the person never chose",
            async () => {
                await setPolicy(policy({ memoryEnabled: { locked: false, value: true }, resumeInterruptedRuns: { locked: false, value: false } }));

                return { organizationId: ORG, userId: USER };
            },
        ],
        [
            "the person's own values in the personal space",
            async () => {
                await run(
                    async (ctx) =>
                        await ctx.db.insert("userSettings", { memoryEnabled: true, resumeInterruptedRuns: false, threadSummariesEnabled: true, userId: USER }),
                );

                return { userId: USER };
            },
        ],
        [
            "a collaborator on someone else's thread, whose row lives elsewhere: the locks and no default",
            async () => {
                await setPolicy(policy({ memoryEnabled: { locked: false, value: true }, resumeInterruptedRuns: { locked: true, value: false } }));

                return { threadId: await THREAD_SETUP(), userId: "collaborator" };
            },
        ],
        [
            "the thread's owner naming the policy when the read cannot see the thread",
            async () => {
                await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, userId: "collaborator" }));
                await setPolicy(policy({ memoryEnabled: { locked: true, value: false } }));

                return { organizationId: ORG, policyUserId: USER, userId: "collaborator" };
            },
        ],
        [
            "a policy that no longer parses",
            async () => {
                await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, userId: USER }));
                await setPolicy("{ not a policy");

                return { organizationId: ORG, userId: USER };
            },
        ],
    ];

    it.each(scenarios)("answers what the full preferences answer for the three settings: %s", async (_name, seed) => {
        const args = await seed();
        const full = await run(async (ctx) => await ctx.runQuery(getUserPreferencesQuery, args));
        const narrow = await run(async (ctx) => await ctx.runQuery(getManagedPreferencesQuery, args));

        expect(narrow).toEqual({
            memoryEnabled: full.memoryEnabled,
            resumeInterruptedRuns: full.resumeInterruptedRuns,
            threadSummariesEnabled: full.threadSummariesEnabled,
        });
    });

    it("answers nothing of the person's personalization", async () => {
        await run(
            async (ctx) => await ctx.db.insert("userSettings", { aboutMe: "private note", customInstructions: "private", nickname: "Nick", userId: USER }),
        );

        const narrow = await run(async (ctx) => await ctx.runQuery(getManagedPreferencesQuery, { userId: USER }));

        // `resumeInterruptedRuns` is left out when nobody chose it: the answer holds these keys at most, and no other.
        expect(Object.keys(narrow).filter((key) => !MANAGED_KEYS.has(key))).toEqual([]);
    });
});

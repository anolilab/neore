/**
 * The server's read of the direct-commit rollout, for the phone. The action's own checks (signed in, fixed answer) run in the harness; the flag read runs over a real
 * `ctx.flags` (`createFlags`, the repo's PostHog provider, a fake PostHog), which the harness does not provide.
 */
import { createFlags } from "@lunora/flags";
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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

vi.mock("cloudflare:workers", () => {
    return { env: {} };
});

const { default: flagsDefinition } = await import("../flags");
const { default: schema } = await import("../schema");
const { createPostHogFlagProvider } = await import("../lib/posthog-flag-provider");
const { getDirectCommitFlag } = await import("./commit-flag");
const { answerDirectCommitFlag, DIRECT_COMMIT_FLAG, readDirectCommitFlag } = await import("./lib/commit-flag");

/** A PostHog that has the flag on for the people in `on` only, and records what it was asked. */
const posthog = (on: ReadonlySet<string>, status = 200) => {
    const asked: { distinct_id: string; flag_keys_to_evaluate: string[] }[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as (typeof asked)[number];

        asked.push(body);

        const flags = Object.fromEntries(body.flag_keys_to_evaluate.map((key) => [key, { enabled: key === DIRECT_COMMIT_FLAG && on.has(body.distinct_id) }]));

        return Response.json({ flags }, { status });
    });

    return { asked, fetchImpl };
};

const KEYED = { POSTHOG_API_KEY: "key" };
const flagsOf = (userId: string | null, fake: ReturnType<typeof posthog>, env: { POSTHOG_API_KEY?: string } = KEYED) =>
    createFlags({ ...flagsDefinition, provider: () => createPostHogFlagProvider({ env, fetchImpl: fake.fetchImpl as never }) }, env, {
        targetingKey: () => flagsDefinition.identify?.({ identity: null, userId }),
    });

describe("readDirectCommitFlag", () => {
    it("reads the flag the web reads, for the caller, and no other flag", async () => {
        const fake = posthog(new Set(["alice"]));

        expect(DIRECT_COMMIT_FLAG).toBe("direct-commit-pr");
        expect(await readDirectCommitFlag(flagsOf("alice", fake), "alice")).toBe(true);
        expect(
            fake.asked.map((request) => {
                return { distinct_id: request.distinct_id, flag_keys_to_evaluate: request.flag_keys_to_evaluate };
            }),
        ).toStrictEqual([{ distinct_id: "alice", flag_keys_to_evaluate: [DIRECT_COMMIT_FLAG] }]);
    });

    it("is off while the flag is off for the caller, and never takes another account's answer", async () => {
        const fake = posthog(new Set(["alice"]));

        expect(await readDirectCommitFlag(flagsOf("bob", fake), "bob")).toBe(false);
        expect(new Set(fake.asked.map((request) => request.distinct_id))).toStrictEqual(new Set(["bob"]));
    });

    it("asks for the caller's id as named, whatever the request's own targeting says", async () => {
        const fake = posthog(new Set(["alice"]));

        expect(await readDirectCommitFlag(flagsOf("mallory", fake), "alice")).toBe(true);
        expect(await readDirectCommitFlag(flagsOf(null, fake), "alice")).toBe(true);
        expect(new Set(fake.asked.map((request) => request.distinct_id))).toStrictEqual(new Set(["alice"]));
    });

    it("is off when PostHog fails, has no key, or the flags object throws", async () => {
        expect(await readDirectCommitFlag(flagsOf("alice", posthog(new Set(["alice"]), 500)), "alice")).toBe(false);
        expect(await readDirectCommitFlag(flagsOf("alice", posthog(new Set(["alice"])), {}), "alice")).toBe(false);
        expect(
            await readDirectCommitFlag(
                {
                    boolean: async () => {
                        throw new Error("down");
                    },
                },
                "alice",
            ),
        ).toBe(false);
    });
});

describe("getDirectCommitFlag", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    it("refuses a caller who is not signed in", async () => {
        await expect(harness.action(getDirectCommitFlag as never, {} as never)).rejects.toThrow("Please sign in to continue");
    });

    it("answers the fixed shape for a signed-in caller (the harness has no `ctx.flags`, so this is the fail-closed path, not a flag read)", async () => {
        expect(await harness.withIdentity({ userId: "alice" } as never).action(getDirectCommitFlag as never, {} as never)).toStrictEqual({ enabled: false });
    });
});

describe("answerDirectCommitFlag", () => {
    it("asks the flag for the id of the signed-in caller, with that id as the targeting key, and answers only `enabled`", async () => {
        const asked: { key: string; targetingKey: unknown }[] = [];
        const flags = {
            boolean: async (key: string, _fallback: boolean, context?: { targetingKey?: unknown }) => {
                asked.push({ key, targetingKey: context?.targetingKey });

                return true;
            },
        };

        expect(await answerDirectCommitFlag({ ctx: { flags: flags as never, user: { userId: "alice" } } })).toStrictEqual({ enabled: true });
        expect(asked).toStrictEqual([{ key: DIRECT_COMMIT_FLAG, targetingKey: "alice" }]);
    });

    it("answers false when the read throws", async () => {
        const flags = {
            boolean: async () => {
                throw new Error("down");
            },
        };

        expect(await answerDirectCommitFlag({ ctx: { flags: flags as never, user: { userId: "alice" } } })).toStrictEqual({ enabled: false });
    });
});

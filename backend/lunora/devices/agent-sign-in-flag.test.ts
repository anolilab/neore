/**
 * The phone's read of the agent sign-in rollout. The action's own checks (signed in, fixed answer) run in the harness; the flag read runs over a real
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
const { getAgentSignInRelay } = await import("./agent-sign-in-flag");
const { AGENT_SIGN_IN_RELAY_FLAG, readAgentSignInRelay } = await import("./lib/agent-sign-in-relay");

/** A PostHog that has the flag on for the people in `on` only, and records who it was asked for. */
const posthog = (on: ReadonlySet<string>, status = 200) => {
    const asked: { distinct_id: string; flag_keys_to_evaluate: string[] }[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as (typeof asked)[number];

        asked.push(body);

        return Response.json({ flags: { [AGENT_SIGN_IN_RELAY_FLAG]: { enabled: on.has(body.distinct_id) } } }, { status });
    });

    return { asked, fetchImpl };
};

/** What `ctx.flags` is for a request of `userId`, as `lunora/flags.ts` builds it (its `identify`), over the fake PostHog. */
const KEYED = { POSTHOG_API_KEY: "key" };
const flagsOf = (userId: string | null, fake: ReturnType<typeof posthog>, env: Record<string, unknown> = KEYED) =>
    createFlags({ ...flagsDefinition, provider: () => createPostHogFlagProvider({ env, fetchImpl: fake.fetchImpl as never }) }, env, {
        targetingKey: () => flagsDefinition.identify?.({ identity: null, userId }),
    });

describe("readAgentSignInRelay", () => {
    it("is on while the flag is on for the caller, and asks for that flag and that person only", async () => {
        const fake = posthog(new Set(["alice"]));

        expect(await readAgentSignInRelay(flagsOf("alice", fake), "alice")).toStrictEqual({ isOn: true });
        expect(fake.asked).toStrictEqual([{ api_key: "key", distinct_id: "alice", flag_keys_to_evaluate: [AGENT_SIGN_IN_RELAY_FLAG] }]);
    });

    it("is off while the flag is off for the caller", async () => {
        expect(await readAgentSignInRelay(flagsOf("alice", posthog(new Set())), "alice")).toStrictEqual({ isOn: false });
    });

    it("never takes another account's answer: bob reads his own flag, alice's being on", async () => {
        const fake = posthog(new Set(["alice"]));

        expect(await readAgentSignInRelay(flagsOf("bob", fake), "bob")).toStrictEqual({ isOn: false });
        expect(fake.asked.map((request) => request.distinct_id)).toStrictEqual(["bob"]);
    });

    it("is off when PostHog fails or has no key", async () => {
        expect(await readAgentSignInRelay(flagsOf("alice", posthog(new Set(["alice"]), 500)), "alice")).toStrictEqual({ isOn: false });
        expect(await readAgentSignInRelay(flagsOf("alice", posthog(new Set(["alice"])), {}), "alice")).toStrictEqual({ isOn: false });
    });

    it("asks for the caller's id as named, whatever the request's own targeting says", async () => {
        const fake = posthog(new Set(["alice"]));

        expect(await readAgentSignInRelay(flagsOf(null, fake), "alice")).toStrictEqual({ isOn: true });
        expect(await readAgentSignInRelay(flagsOf("mallory", fake), "alice")).toStrictEqual({ isOn: true });
        expect(fake.asked.map((request) => request.distinct_id)).toStrictEqual(["alice", "alice"]);
    });

    it("is off when the flags object itself throws", async () => {
        const flags = {
            boolean: async () => {
                throw new Error("down");
            },
        };

        expect(await readAgentSignInRelay(flags, "alice")).toStrictEqual({ isOn: false });
    });
});

describe("getAgentSignInRelay", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    it("refuses a caller who is not signed in", async () => {
        await expect(harness.action(getAgentSignInRelay as never, {} as never)).rejects.toThrow();
    });

    it("answers the fixed shape for a signed-in caller (the harness has no `ctx.flags`, so this is the fail-closed path, not a flag read)", async () => {
        expect(await harness.withIdentity({ userId: "alice" } as never).action(getAgentSignInRelay as never, {} as never)).toStrictEqual({ isOn: false });
    });
});

describe("lunora/flags.ts", () => {
    it("targets the signed-in user's id, the distinct id the web app identifies PostHog with, and nobody when signed out", () => {
        expect(flagsDefinition.identify?.({ identity: null, userId: "u1" })).toBe("u1");
        expect(flagsDefinition.identify?.({ identity: null, userId: null })).toBeUndefined();
    });
});

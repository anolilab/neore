/**
 * The server's read of the two relay rollouts, for every client. The action's own checks (signed in, fixed answer) run in the harness; the flag read runs over a real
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
const { getRelayFlags } = await import("./relay-flags");
const { CONNECTOR_SIGN_IN_FLAG: CONNECTOR_FLAG } = await import("../agent/connector-state-shape");
const { AGENT_SIGN_IN_RELAY_FLAG, readRelayFlags } = await import("./lib/relay-flags");

/** A PostHog that has each flag on for the people in `on[flag]` only (a flag with no entry is off for everyone), and records what it was asked. */
const posthog = (on: Record<string, ReadonlySet<string>>, status = 200) => {
    const asked: { distinct_id: string; flag_keys_to_evaluate: string[] }[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as (typeof asked)[number];

        asked.push(body);

        const flags = Object.fromEntries(body.flag_keys_to_evaluate.map((key) => [key, { enabled: on[key]?.has(body.distinct_id) === true }]));

        return Response.json({ flags }, { status });
    });

    return { asked, fetchImpl };
};

const byText = (left: string, right: string): number => left.localeCompare(right);

const askedFor = (fake: ReturnType<typeof posthog>) =>
    fake.asked.map((request) => `${request.distinct_id}:${request.flag_keys_to_evaluate.join(",")}`).toSorted(byText);

/** What `ctx.flags` is for a request of `userId`, as `lunora/flags.ts` builds it (its `identify`), over the fake PostHog. */
const KEYED = { POSTHOG_API_KEY: "key" };
const flagsOf = (userId: string | null, fake: ReturnType<typeof posthog>, env: Record<string, unknown> = KEYED) =>
    createFlags({ ...flagsDefinition, provider: () => createPostHogFlagProvider({ env, fetchImpl: fake.fetchImpl as never }) }, env, {
        targetingKey: () => flagsDefinition.identify?.({ identity: null, userId }),
    });

const ALICE_ALL = { [AGENT_SIGN_IN_RELAY_FLAG]: new Set(["alice"]), [CONNECTOR_FLAG]: new Set(["alice"]) };

describe("readRelayFlags", () => {
    it("reads the two relay flags for the caller, and no other flag", async () => {
        const fake = posthog(ALICE_ALL);

        expect(await readRelayFlags(flagsOf("alice", fake), "alice")).toStrictEqual({ agentSignInRelay: true, connectorSignInCard: true });
        expect(askedFor(fake)).toStrictEqual([`alice:${CONNECTOR_FLAG}`, `alice:${AGENT_SIGN_IN_RELAY_FLAG}`].toSorted(byText));
    });

    it("answers each flag on its own", async () => {
        expect(await readRelayFlags(flagsOf("alice", posthog({ [AGENT_SIGN_IN_RELAY_FLAG]: new Set(["alice"]) })), "alice")).toStrictEqual({
            agentSignInRelay: true,
            connectorSignInCard: false,
        });
        expect(await readRelayFlags(flagsOf("alice", posthog({ [CONNECTOR_FLAG]: new Set(["alice"]) })), "alice")).toStrictEqual({
            agentSignInRelay: false,
            connectorSignInCard: true,
        });
    });

    it("is off for both while both are off for the caller", async () => {
        expect(await readRelayFlags(flagsOf("alice", posthog({})), "alice")).toStrictEqual({ agentSignInRelay: false, connectorSignInCard: false });
    });

    it("never takes another account's answer: bob reads his own flags, alice's being on", async () => {
        const fake = posthog(ALICE_ALL);

        expect(await readRelayFlags(flagsOf("bob", fake), "bob")).toStrictEqual({ agentSignInRelay: false, connectorSignInCard: false });
        expect(new Set(fake.asked.map((request) => request.distinct_id))).toStrictEqual(new Set(["bob"]));
    });

    it("is off for both when PostHog fails or has no key", async () => {
        const off = { agentSignInRelay: false, connectorSignInCard: false };

        expect(await readRelayFlags(flagsOf("alice", posthog(ALICE_ALL, 500)), "alice")).toStrictEqual(off);
        expect(await readRelayFlags(flagsOf("alice", posthog(ALICE_ALL), {}), "alice")).toStrictEqual(off);
    });

    it("asks for the caller's id as named, whatever the request's own targeting says", async () => {
        const fake = posthog(ALICE_ALL);

        expect(await readRelayFlags(flagsOf(null, fake), "alice")).toStrictEqual({ agentSignInRelay: true, connectorSignInCard: true });
        expect(await readRelayFlags(flagsOf("mallory", fake), "alice")).toStrictEqual({ agentSignInRelay: true, connectorSignInCard: true });
        expect(new Set(fake.asked.map((request) => request.distinct_id))).toStrictEqual(new Set(["alice"]));
    });

    it("keeps one failing read from switching the other flag off", async () => {
        const flags = {
            boolean: async (key: string) => {
                if (key === CONNECTOR_FLAG) {
                    throw new Error("down");
                }

                return true;
            },
        };

        expect(await readRelayFlags(flags, "alice")).toStrictEqual({ agentSignInRelay: true, connectorSignInCard: false });
    });

    it("is off for both when the flags object itself throws", async () => {
        const flags = {
            boolean: async () => {
                throw new Error("down");
            },
        };

        expect(await readRelayFlags(flags, "alice")).toStrictEqual({ agentSignInRelay: false, connectorSignInCard: false });
    });
});

describe("getRelayFlags", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    it("refuses a caller who is not signed in", async () => {
        await expect(harness.action(getRelayFlags as never, {} as never)).rejects.toThrow("Please sign in to continue");
    });

    it("answers the fixed shape for a signed-in caller (the harness has no `ctx.flags`, so this is the fail-closed path, not a flag read)", async () => {
        expect(await harness.withIdentity({ userId: "alice" } as never).action(getRelayFlags as never, {} as never)).toStrictEqual({
            agentSignInRelay: false,
            connectorSignInCard: false,
        });
    });
});

describe("lunora/flags.ts", () => {
    it("targets the signed-in user's id, the distinct id the web app identifies PostHog with, and nobody when signed out", () => {
        expect(flagsDefinition.identify?.({ identity: null, userId: "u1" })).toBe("u1");
        expect(flagsDefinition.identify?.({ identity: null, userId: null })).toBeUndefined();
    });
});

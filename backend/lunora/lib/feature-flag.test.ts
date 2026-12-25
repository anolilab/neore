import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => {
    return { env: {} };
});

const { isFeatureFlagEnabled, readFeatureFlag } = await import("./feature-flag");

const answer = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));

describe("isFeatureFlagEnabled", () => {
    const env = { POSTHOG_API_KEY: "project-key", POSTHOG_HOST: "https://eu.i.posthog.com/" };

    it("is on when PostHog evaluates the flag on, in either answer shape", async () => {
        expect(await isFeatureFlagEnabled("f", "u1", { env, fetchImpl: answer({ flags: { f: { enabled: true } } }) })).toBe(true);
        expect(await isFeatureFlagEnabled("f", "u1", { env, fetchImpl: answer({ featureFlags: { f: true } }) })).toBe(true);
    });

    it("asks for the one flag and one person", async () => {
        const fetchImpl = answer({ flags: { f: { enabled: true } } });

        await isFeatureFlagEnabled("f", "u1", { env, fetchImpl });

        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];

        expect(url).toBe("https://eu.i.posthog.com/flags?v=2");
        expect(JSON.parse(String(init.body))).toStrictEqual({ api_key: "project-key", distinct_id: "u1", flag_keys_to_evaluate: ["f"] });
    });

    it("fails closed: off for a flag that is off or missing, a refused or failing call, an unreadable answer or no key", async () => {
        expect(await isFeatureFlagEnabled("f", "u1", { env, fetchImpl: answer({ flags: { f: { enabled: false } } }) })).toBe(false);
        expect(await isFeatureFlagEnabled("f", "u1", { env, fetchImpl: answer({ flags: {} }) })).toBe(false);
        expect(await isFeatureFlagEnabled("f", "u1", { env, fetchImpl: answer({ flags: { f: { enabled: true } } }, 500) })).toBe(false);
        expect(
            await isFeatureFlagEnabled("f", "u1", {
                env,
                fetchImpl: vi.fn(async () => {
                    throw new Error("down");
                }),
            }),
        ).toBe(false);
        expect(await isFeatureFlagEnabled("f", "u1", { env, fetchImpl: vi.fn(async () => new Response("not json")) })).toBe(false);

        const fetchImpl = answer({ flags: { f: { enabled: true } } });

        expect(await isFeatureFlagEnabled("f", "u1", { env: {}, fetchImpl })).toBe(false);
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe("readFeatureFlag", () => {
    const env = { POSTHOG_API_KEY: "project-key" };

    it("tells a flag that is off from one nobody could read", async () => {
        expect(await readFeatureFlag("f", "u1", { env, fetchImpl: answer({ flags: { f: { enabled: false } } }) })).toBe(false);
        expect(await readFeatureFlag("f", "u1", { env: {}, fetchImpl: answer({}) })).toBe(false);
        expect(await readFeatureFlag("f", "u1", { env, fetchImpl: answer({}, 500) })).toBeUndefined();
        expect(await readFeatureFlag("f", "u1", { env, fetchImpl: answer(true) })).toBe(false);
        expect(await readFeatureFlag("f", "u1", { env, fetchImpl: vi.fn(async () => new Response("not json")) })).toBeUndefined();
    });
});

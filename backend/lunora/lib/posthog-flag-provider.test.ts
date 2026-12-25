import { OpenFeature } from "@openfeature/server-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => {
    return { env: {} };
});

const { createPostHogFlagProvider } = await import("./posthog-flag-provider");

const env = { POSTHOG_API_KEY: "project-key", POSTHOG_HOST: "https://eu.i.posthog.com/" };
const answer = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));
const providerOver = (fetchImpl: ReturnType<typeof answer>, config: Record<string, string> = env) =>
    createPostHogFlagProvider({ env: config, fetchImpl: fetchImpl as never });
const context = { targetingKey: "u1" };
const valueOf = async <T>(pending: Promise<{ value: T }>): Promise<T> => {
    const { value } = await pending;

    return value;
};

describe("createPostHogFlagProvider: boolean", () => {
    it("is on when PostHog evaluates the flag on, in either answer shape, and asks for the one flag and person", async () => {
        const fetchImpl = answer({ flags: { f: { enabled: true, reason: { code: "condition_match" }, variant: "test" } } });
        const found = await providerOver(fetchImpl).resolveBooleanEvaluation("f", false, context, console as never);

        expect(found).toMatchObject({ flagMetadata: { reason: "condition_match" }, reason: "TARGETING_MATCH", value: true, variant: "test" });

        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];

        expect(url).toBe("https://eu.i.posthog.com/flags?v=2");
        expect(JSON.parse(String(init.body))).toStrictEqual({ api_key: "project-key", distinct_id: "u1", flag_keys_to_evaluate: ["f"] });
        expect(await valueOf(providerOver(answer({ featureFlags: { f: true } })).resolveBooleanEvaluation("f", false, context, console as never))).toBe(true);
    });

    it("is off for a flag that is off, and the default for a flag PostHog does not know", async () => {
        expect(await valueOf(providerOver(answer({ flags: { f: { enabled: false } } })).resolveBooleanEvaluation("f", true, context, console as never))).toBe(
            false,
        );

        const missing = await providerOver(answer({ flags: {} })).resolveBooleanEvaluation("f", true, context, console as never);

        expect(missing).toMatchObject({ errorCode: "FLAG_NOT_FOUND", reason: "ERROR", value: true });
    });

    it("resolves with the default for an HTTP error, a failing or timed-out call, an unreadable answer, no key or no person", async () => {
        const timedOut = vi.fn(async () => {
            throw new DOMException("deadline", "TimeoutError");
        });

        for (const fetchImpl of [answer({}, 500), timedOut, vi.fn(async () => new Response("not json")), answer(null)]) {
            const found = await providerOver(fetchImpl as never).resolveBooleanEvaluation("f", false, context, console as never);

            expect(found).toMatchObject({ errorCode: "GENERAL", reason: "ERROR", value: false });
        }

        const unconfigured = answer({ flags: { f: { enabled: true } } });

        expect(await providerOver(unconfigured, {}).resolveBooleanEvaluation("f", false, context, console as never)).toMatchObject({
            errorCode: "PROVIDER_NOT_READY",
            value: false,
        });
        expect(await providerOver(unconfigured).resolveBooleanEvaluation("f", false, {}, console as never)).toMatchObject({
            errorCode: "TARGETING_KEY_MISSING",
            value: false,
        });
        expect(unconfigured).not.toHaveBeenCalled();
    });
});

describe("createPostHogFlagProvider: string, number and object", () => {
    it("reads the variant as a string", async () => {
        const provider = providerOver(answer({ flags: { f: { enabled: true, variant: "b" } } }));

        expect(await provider.resolveStringEvaluation("f", "control", context, console as never)).toMatchObject({ value: "b", variant: "b" });
        expect(await providerOver(answer({ featureFlags: { f: "c" } })).resolveStringEvaluation("f", "control", context, console as never)).toMatchObject({
            value: "c",
        });
    });

    it("is the default for a flag with no variant, and for one that is off", async () => {
        const plain = providerOver(answer({ flags: { f: { enabled: true } } }));

        expect(await plain.resolveStringEvaluation("f", "control", context, console as never)).toMatchObject({ errorCode: "TYPE_MISMATCH", value: "control" });
        expect(
            await providerOver(answer({ flags: { f: { enabled: false } } })).resolveStringEvaluation("f", "control", context, console as never),
        ).toMatchObject({
            value: "control",
        });
    });

    it("reads a payload as a number or an object, from either place, text or parsed", async () => {
        const withPayload = (payload: unknown) => providerOver(answer({ flags: { f: { enabled: true, metadata: { payload } } } }));

        expect(await valueOf(withPayload("25").resolveNumberEvaluation("f", 1, context, console as never))).toBe(25);
        expect(await valueOf(withPayload(7).resolveNumberEvaluation("f", 1, context, console as never))).toBe(7);
        expect(await valueOf(withPayload('{"a":1}').resolveObjectEvaluation("f", {}, context, console as never))).toStrictEqual({ a: 1 });
        const legacy = providerOver(answer({ featureFlagPayloads: { f: '["x"]' }, featureFlags: { f: true } }));

        expect(await valueOf(legacy.resolveObjectEvaluation("f", [], context, console as never))).toStrictEqual(["x"]);
    });

    it("is the default for a payload of the wrong type, one that does not parse, or none", async () => {
        const withPayload = (payload: unknown) => providerOver(answer({ flags: { f: { enabled: true, metadata: { payload } } } }));

        expect(await withPayload('"text"').resolveNumberEvaluation("f", 1, context, console as never)).toMatchObject({ errorCode: "TYPE_MISMATCH", value: 1 });
        expect(await withPayload("{oops").resolveObjectEvaluation("f", { d: true }, context, console as never)).toMatchObject({
            errorCode: "TYPE_MISMATCH",
            value: { d: true },
        });
        expect(await withPayload(undefined).resolveNumberEvaluation("f", 1, context, console as never)).toMatchObject({ errorCode: "TYPE_MISMATCH", value: 1 });
    });
});

describe("through the OpenFeature client", () => {
    afterEach(async () => {
        await OpenFeature.close();
    });

    it("never throws: a failed read is the default value", async () => {
        await OpenFeature.setProviderAndWait("posthog-test", providerOver(answer({}, 500)));

        const client = OpenFeature.getClient("posthog-test");

        expect(await client.getBooleanValue("f", false, context)).toBe(false);
        const details = await client.getBooleanDetails("f", false, context);

        expect(details.errorCode).toBe("GENERAL");

        await OpenFeature.setProviderAndWait("posthog-test", providerOver(answer({ flags: { f: { enabled: true } } })));

        expect(await OpenFeature.getClient("posthog-test").getBooleanValue("f", false, context)).toBe(true);
    });
});

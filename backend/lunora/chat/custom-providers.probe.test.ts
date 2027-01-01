/**
 * The connection test of a custom endpoint (`probeCustomProvider`): what its model list may weigh and how long the request and the body may take.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    // `lib/encryption.ts` reads the key at import.
    process.env.ENCRYPTION_KEY ??= btoa(String.fromCodePoint(...Array.from({ length: 32 }, (_, index) => index + 1)));
});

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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import schema from "../schema";
// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import { probeCustomProvider } from "./custom-providers";
// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import { PROBE_MAX_BYTES, PROBE_TIMEOUT_MS } from "./lib/custom-providers";

const USER = "user-a";
const ARGS = { apiKey: "key", baseUrl: "https://models.example.com/v1", type: "openai" };

let harness: ReturnType<typeof lunoraTest>;

const probe = async (): Promise<{ error?: string; models?: unknown[]; ok: boolean }> =>
    (await harness.withIdentity({ userId: USER } as never).action(probeCustomProvider as never, ARGS as never)) as { error?: string; ok: boolean };

const answer = (body: BodyInit | ReadableStream<Uint8Array>): void => {
    vi.stubGlobal("fetch", async () => new Response(body as BodyInit, { headers: { "content-type": "application/json" } }));
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.unstubAllGlobals();
});

describe("probeCustomProvider", () => {
    it("lists the models of an answer", async () => {
        answer(JSON.stringify({ data: [{ id: "model-a" }] }));

        await expect(probe()).resolves.toMatchObject({ ok: true });
    });

    it("refuses a model list over the limit, never half read, and stops reading it", async () => {
        let sent = 0;

        answer(
            new ReadableStream<Uint8Array>({
                pull: (controller) => {
                    sent += 1;
                    controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
                },
            }),
        );

        await expect(probe()).resolves.toStrictEqual({ error: "The endpoint's model list is too large to read", ok: false });
        expect(sent * 1024 * 1024).toBeLessThanOrEqual(PROBE_MAX_BYTES + 2 * 1024 * 1024);
    });

    it("says a body that runs out the deadline gave no response, not that it is no JSON", async () => {
        answer(
            new ReadableStream<Uint8Array>({
                pull: (controller) => {
                    controller.error(new DOMException("The operation timed out", "TimeoutError"));
                },
            }),
        );

        await expect(probe()).resolves.toStrictEqual({ error: `No response within ${PROBE_TIMEOUT_MS / 1000}s`, ok: false });
    });

    it("still says an answer that is no JSON is no JSON", async () => {
        answer("<html>nope</html>");

        await expect(probe()).resolves.toMatchObject({ error: expect.stringContaining("did not return JSON"), ok: false });
    });
});

/**
 * `transcribeClip` sends a recorded clip to a paid speech-to-text call, so:
 * guests are refused, the daily allowance is charged by the clip's seconds
 * before the gateway is reached, the user's own OpenAI key rides along for BYOK
 * billing, and neither the audio nor the text is saved.
 *
 * `gatewayFetch` is pointed at a fake binding; the global `fetch` throws.
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import { createRatelimit } from "../lib/rate-limiter";
import schema from "../schema";
import { MAX_DICTATION_SECONDS } from "../lib/document-limits";
import { TRANSCRIPTION_DAILY_LIMIT_MESSAGE, TRANSCRIPTION_GUEST_MESSAGE } from "./lib/transcribe";
import { getVoiceAllowance, MAX_CLIP_SECONDS, transcribeClip } from "./transcription";

const { activeOrganization, binding, providerKeys, registry, sessionFrom, users } = vi.hoisted(() => {
    const organization = { current: null as { id: string } | null };

    return {
        activeOrganization: organization,
        /** The fake `SERVICE_LLM_GATEWAY` binding: what `ctx.services.llmGateway.fetch` would reach. */
        binding: { contexts: [] as unknown[], fetch: undefined as unknown as (input: Request | string | URL, init?: RequestInit) => Promise<Response> },
        providerKeys: { current: {} as Record<string, string> },
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: organization.current, id: context.auth.userId, isAdmin: false, plan: null, role: null, userId: context.auth.userId }
                : null,
        users: new Map<string, { isAnonymous?: boolean; role?: string }>(),
    };
});

// The test identity has no sign-in session to place: its space is the personal one.
vi.mock("../chat/lib/session-organization", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        readSessionOrganization: async () => {
            return { kind: "personal" };
        },
    };
});
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../lib/services", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/services")>()),
        gatewayFetch: (ctx: unknown) => {
            binding.contexts.push(ctx);

            return async (input: Request | string | URL, init?: RequestInit) => await binding.fetch(input, init);
        },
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

// The per-minute bucket is not under test; the daily charge goes through `applyRateLimit`.
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// `user` is a `.global()` (D1) table the in-memory harness cannot write.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            const user = users.get(userId);

            return user ? { _id: userId, ...user } : null;
        },
    };
});

const MEMBER = "member-1";
const GUEST = "guest-1";
const GATEWAY = "https://llm-gateway.internal";
const AUDIO = btoa("fake m4a bytes");

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
const gatewayCalls: { body: Record<string, unknown>; url: string }[] = [];

const transcribe = async (userId: string, durationMs = 2500): Promise<{ text: string }> =>
    (await harness.withIdentity({ userId } as never).action(transcribeClip as never, { audio: AUDIO, durationMs } as never)) as { text: string };

const remainingSeconds = async (userId: string): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const { remaining } = await createRatelimit("voice/dailyTranscribeSeconds:free", ctx.db as never).getRemaining(userId);

        return remaining;
    });

beforeAll(async () => {
    registerModule(registry, "auth_functions", await import("../auth/functions"));
    registerModule(registry, "auth_organization_policy", await import("../auth/organization-policy"));
    registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
    registerModule(registry, "voice_transcription", await import("./transcription"));
    // Decrypting real BYOK ciphertext is not under test: answer with plaintext keys.
    registry.set(
        "auth_functions:getDecryptedProviderKeysQuery",
        internalQuery
            .input({ userId: v.string() })
            .output(v.record(v.string(), v.string()))
            .query(async () => providerKeys.current),
    );
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    users.set(MEMBER, {});
    users.set(GUEST, { isAnonymous: true });
    providerKeys.current = {};
    activeOrganization.current = null;
    binding.contexts.length = 0;
    binding.fetch = async (input, init) => {
        gatewayCalls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, url: String(input) });

        return Response.json({ costMicrodollars: 300, seconds: 2.4, text: "  hello there  " });
    };
    vi.stubGlobal("fetch", async () => {
        throw new Error("transcribeClip called the global fetch instead of the gateway's service binding");
    });
});

afterEach(() => {
    harness.close();
    users.clear();
    gatewayCalls.length = 0;
    vi.unstubAllGlobals();
});

describe("transcribeClip", () => {
    it("refuses a guest before charging or calling the gateway", async () => {
        const before = await remainingSeconds(GUEST);

        await expect(transcribe(GUEST)).rejects.toThrow(TRANSCRIPTION_GUEST_MESSAGE);
        expect(gatewayCalls).toHaveLength(0);
        expect(await remainingSeconds(GUEST)).toBe(before);
    });

    it("returns the trimmed text, charges the clip's seconds, sends the user's own key, and saves nothing", async () => {
        providerKeys.current = { fal: "other", openai: "user-openai-key" };
        activeOrganization.current = { id: "org-1" };
        const before = await remainingSeconds(MEMBER);

        await expect(transcribe(MEMBER, 2500)).resolves.toEqual({ text: "hello there" });

        expect(await remainingSeconds(MEMBER)).toBe(before - 3);
        expect(gatewayCalls).toEqual([
            {
                body: expect.objectContaining({ audio: AUDIO, durationSeconds: 3, orgId: "org-1", providerApiKey: "user-openai-key", userId: MEMBER }),
                url: `${GATEWAY}/internal/transcription`,
            },
        ]);

        const rows = await harness.run(async (ctx: any) => [
            ...(await ctx.db.messages.findMany({ limit: 1 }).then((found: { page: any[] }) => found.page)),
            ...(await ctx.db.chatFiles.findMany({ limit: 1 }).then((found: { page: any[] }) => found.page)),
        ]);

        expect(rows).toEqual([]);
    });

    it("refuses once the daily allowance cannot cover the clip, without calling the gateway", async () => {
        await harness.run(async (ctx: any) => {
            const limiter = createRatelimit("voice/dailyTranscribeSeconds:free", ctx.db as never);
            const { remaining } = await limiter.getRemaining(MEMBER);

            await limiter.limit(MEMBER, { count: remaining - 1 });
        });

        await expect(transcribe(MEMBER, 5000)).rejects.toThrow(TRANSCRIPTION_DAILY_LIMIT_MESSAGE);
        expect(gatewayCalls).toHaveLength(0);
    });

    it("charges by the clip's size when the phone understates its length, and charges what the provider measured beyond that", async () => {
        const before = await remainingSeconds(MEMBER);

        // 40 000 base64 characters are 30 000 bytes: 7 s at the app's bitrate and its container, whatever the phone says.
        await harness.withIdentity({ userId: MEMBER } as never).action(transcribeClip as never, { audio: "A".repeat(40_000), durationMs: 1 } as never);

        expect(gatewayCalls[0]?.body.durationSeconds).toBe(7);
        expect(await remainingSeconds(MEMBER)).toBe(before - 7);

        binding.fetch = async () => Response.json({ seconds: 12.2, text: "longer" });
        await transcribe(MEMBER, 2000);

        expect(await remainingSeconds(MEMBER)).toBe(before - 7 - 13);
    });

    it("books provider-measured seconds past the allowance as debt, so the next clip is refused", async () => {
        await harness.run(async (ctx: any) => {
            const limiter = createRatelimit("voice/dailyTranscribeSeconds:free", ctx.db as never);
            const { remaining } = await limiter.getRemaining(MEMBER);

            await limiter.limit(MEMBER, { count: remaining - 5 });
        });
        binding.fetch = async () => Response.json({ seconds: 400, text: "a long one" });

        await expect(transcribe(MEMBER, 2000)).resolves.toEqual({ text: "a long one" });
        await expect(transcribe(MEMBER, 1000)).rejects.toThrow(TRANSCRIPTION_DAILY_LIMIT_MESSAGE);
    });

    it("refuses a clip longer than the cap", async () => {
        await expect(transcribe(MEMBER, (MAX_CLIP_SECONDS + 5) * 1000)).rejects.toThrow("too long");
        expect(gatewayCalls).toHaveLength(0);
    });

    it("surfaces a gateway failure", async () => {
        binding.fetch = async () => Response.json({ error: "boom" }, { status: 502 });

        const before = await remainingSeconds(MEMBER);

        await expect(transcribe(MEMBER)).rejects.toThrow("Transcription gateway error");
        // The same recording can be tried again without paying for it twice.
        expect(await remainingSeconds(MEMBER)).toBe(before);
    });
});

describe("getVoiceAllowance", () => {
    const allowance = async (userId: string): Promise<{ secondsLeft: number }> =>
        (await harness.withIdentity({ userId } as never).action(getVoiceAllowance as never, {} as never)) as { secondsLeft: number };

    const spend = async (count: number) => {
        await harness.run(async (ctx: any) => {
            await createRatelimit("voice/dailyTranscribeSeconds:free", ctx.db as never).limit(MEMBER, { count });
        });
    };

    it("says how long a recording may be, charging nothing, and refuses once the day is used up", async () => {
        const total = await remainingSeconds(MEMBER);

        await expect(allowance(MEMBER)).resolves.toEqual({ secondsLeft: Math.min(total, MAX_DICTATION_SECONDS) });

        await spend(total - 45);

        await expect(allowance(MEMBER)).resolves.toEqual({ secondsLeft: 45 });
        expect(await remainingSeconds(MEMBER)).toBe(45);

        await spend(45);

        await expect(allowance(MEMBER)).rejects.toThrow(TRANSCRIPTION_DAILY_LIMIT_MESSAGE);
    });

    it("refuses a guest before they speak, and holds an admin to the longest recording only", async () => {
        users.set("admin-1", { role: "admin" });

        await expect(allowance(GUEST)).rejects.toThrow(TRANSCRIPTION_GUEST_MESSAGE);
        await expect(allowance("admin-1")).resolves.toEqual({ secondsLeft: MAX_DICTATION_SECONDS });
    });
});

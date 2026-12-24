/**
 * `translateMessage` is a model call on client-supplied text, so: guests are
 * refused, each cache MISS is charged to the daily text quota (a hit is free),
 * and the output budget follows the text's length.
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import { createRatelimit } from "../lib/rate-limiter";
import schema from "../schema";
import { MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE } from "./lib/model-filter-rules";
import { MAX_TRANSLATION_OUTPUT_TOKENS, translationOutputTokens } from "./lib/translate-message";
import { TRANSLATE_GUEST_MESSAGE, translateMessage } from "./translate";

const { generateText, modelSpaces, registry, sessionFrom, users } = vi.hoisted(() => {
    return {
        generateText: vi.fn(),
        modelSpaces: [] as unknown[],
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, plan: null, role: null, userId: context.auth.userId }
                : null,
        users: new Map<string, { isAnonymous?: boolean }>(),
    };
});

// The test identity has no sign-in session to place: its space is the personal one.
vi.mock("./lib/session-organization", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        readSessionOrganization: async () => {
            return { kind: "personal" };
        },
    };
});
// Records the space each utility-model lookup is made in. A personal space runs the real lookup; an organization's list is not under test.
vi.mock("./lib/model-filter-rules", async (importOriginal) => {
    const original = await importOriginal<typeof import("./lib/model-filter-rules")>();

    return {
        ...original,
        getUtilityModelForUser: async (...args: Parameters<typeof original.getUtilityModelForUser>) => {
            modelSpaces.push(args[2].space);

            if (args[2].space.organizationId !== null) {
                return {};
            }

            return await original.getUtilityModelForUser(...args);
        },
    };
});
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});

vi.mock("../lib/utility-model", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/utility-model")>()),
        getUtilityModel: async () => {
            return {};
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

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const translate = async (userId: string, text: string): Promise<{ cached: boolean; translation: string }> =>
    (await harness.withIdentity({ userId } as never).action(translateMessage as never, { messageId: "m1", targetLanguage: "de", text } as never)) as {
        cached: boolean;
        translation: string;
    };

const remainingText = async (userId: string): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const { remaining } = await createRatelimit("chat/dailyText:free", ctx.db as never).getRemaining(userId);

        return remaining;
    });

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("./sensitive-terms-store"));
    registerModule(registry, "auth_functions", await import("../auth/functions"));
    registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
    registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    users.set(MEMBER, {});
    users.set(GUEST, { isAnonymous: true });
    generateText.mockResolvedValue({ text: "Hallo Welt" });
});

afterEach(() => {
    modelSpaces.length = 0;
    harness.close();
    users.clear();
    generateText.mockReset();
});

describe("translateMessage", () => {
    it("answers a BAD_REQUEST that says so, not an internal error, when the model filter rules cannot be read", async () => {
        registry.set(
            "auth_functions:getAgentModulePreferencesQuery",
            internalQuery.input({ userId: v.string() }).query(async () => {
                throw new Error("D1 unavailable");
            }),
        );

        try {
            await expect(translate(MEMBER, "Hello world")).rejects.toMatchObject({ code: "BAD_REQUEST", message: MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE });
        } finally {
            registerModule(registry, "auth_functions", await import("../auth/functions"));
        }

        expect(generateText).not.toHaveBeenCalled();
    });

    it("refuses a guest before any model call", async () => {
        await expect(translate(GUEST, "Hello world")).rejects.toThrow(TRANSLATE_GUEST_MESSAGE);
        expect(generateText).not.toHaveBeenCalled();
    });

    it("charges the daily text quota on a miss, and not on a cache hit", async () => {
        const before = await remainingText(MEMBER);

        await expect(translate(MEMBER, "Hello world")).resolves.toMatchObject({ cached: false, translation: "Hallo Welt" });
        expect(await remainingText(MEMBER)).toBe(before - 1);

        await expect(translate(MEMBER, "Hello world")).resolves.toMatchObject({ cached: true });
        expect(await remainingText(MEMBER)).toBe(before - 1);
        expect(generateText).toHaveBeenCalledOnce();
    });

    it("sizes the output budget to the text, not the 8,000-token maximum", async () => {
        await translate(MEMBER, "Hello world");

        expect(generateText.mock.calls[0]?.[0]).toMatchObject({ maxOutputTokens: translationOutputTokens("Hello world") });
    });
});

describe("translateMessage in a named chat", () => {
    const OWNER = "owner-1";
    const SHARED_CHAT = { organizationId: "org-1", userId: OWNER };

    /** The chat read answers `thread`, and the read gate `outcome`, for whoever asks. */
    const stubChat = (thread: object | null, outcome: "denied" | "locked" | "ok") => {
        registry.set(
            "agent_threads:getThreadInternal",
            internalQuery.input({ threadId: v.string() }).query(async () => thread),
        );
        registry.set(
            "chat_functions:gateThreadAction",
            internalQuery.input({ level: v.string(), threadId: v.string(), userId: v.string() }).query(async () => {
                return { outcome };
            }),
        );
    };

    const translateIn = async (userId: string, threadId: string) =>
        await harness
            .withIdentity({ userId } as never)
            .action(translateMessage as never, { messageId: "m1", targetLanguage: "de", text: "Hello world", threadId } as never);

    it("applies the organization of a shared chat to a collaborator who may read it, judged by the owner's membership", async () => {
        stubChat(SHARED_CHAT, "ok");

        await translateIn(MEMBER, "t1");

        expect(modelSpaces).toEqual([{ organizationId: "org-1", policyUserId: OWNER }]);
    });

    it("ignores a chat the caller may not read, so naming it picks no space", async () => {
        stubChat(SHARED_CHAT, "denied");

        await translateIn(MEMBER, "t1");

        expect(modelSpaces).toEqual([{ organizationId: null }]);
    });

    it("translates from the session's space when the chat cannot be found, not with the policy refusal", async () => {
        stubChat(null, "ok");

        await expect(translateIn(MEMBER, "gone")).resolves.toMatchObject({ translation: "Hallo Welt" });
        expect(modelSpaces).toEqual([{ organizationId: null }]);
    });
});

describe("translationOutputTokens", () => {
    it("scales with the text and stays within its floor and cap", () => {
        expect(translationOutputTokens("Hi")).toBe(256);
        expect(translationOutputTokens("x".repeat(4000))).toBe(2000);
        expect(translationOutputTokens("x".repeat(20_000))).toBe(MAX_TRANSLATION_OUTPUT_TOKENS);
    });
});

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
import { ORGANIZATION_MODEL_POLICY_MESSAGE } from "./lib/policy-space";
import { MAX_TRANSLATION_OUTPUT_TOKENS, translationOutputTokens } from "./lib/translate-message";
import { TRANSLATE_GUEST_MESSAGE, translateMessage } from "./translate";

const { callOnShard, generateText, modelSpaces, registry, sessionFrom, users } = vi.hoisted(() => {
    return {
        callOnShard: vi.fn(),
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
// The owner's shard is a Durable Object the harness has none of: `callOnShard` answers for it.
vi.mock("../lib/cross-shard", () => {
    return { callOnShard };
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

    /**
     * What a collaborator's shard holds: no row of the owner's chat (it lives on the owner's shard), and `grantOwner` as the owner the
     * grant names. The owner's shard answers `thread` for the row and `gate` for the read gate.
     */
    const stubChat = (options: { gate?: "denied" | "locked" | "ok"; grantOwner: string | null; thread: object | null }) => {
        registry.set(
            "agent_threads:getThreadInternal",
            internalQuery.input({ threadId: v.string() }).query(async () => null),
        );
        registry.set(
            "agent_sharing:getGrantOwner",
            internalQuery.input({ threadId: v.string(), userId: v.string() }).query(async () => options.grantOwner),
        );
        callOnShard.mockImplementation(async (reference: unknown) =>
            JSON.stringify(reference).includes("gateThreadAction") ? { outcome: options.gate ?? "ok" } : options.thread,
        );
    };

    const translateIn = async (userId: string, threadId: string) =>
        await harness
            .withIdentity({ userId } as never)
            .action(translateMessage as never, { messageId: "m1", targetLanguage: "de", text: "Hello world", threadId } as never);

    beforeEach(() => {
        callOnShard.mockReset();
    });

    it("judges a shared chat held on the owner's shard by its organization and the owner's membership", async () => {
        stubChat({ grantOwner: OWNER, thread: SHARED_CHAT });

        await translateIn(MEMBER, "t1");

        expect(modelSpaces).toEqual([{ organizationId: "org-1", policyUserId: OWNER }]);
        expect(callOnShard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: MEMBER }), { shardKey: OWNER });
    });

    it("ignores a chat the owner's shard will not let the caller read, so naming it picks no space", async () => {
        stubChat({ gate: "denied", grantOwner: OWNER, thread: SHARED_CHAT });

        await translateIn(MEMBER, "t1");

        expect(modelSpaces).toEqual([{ organizationId: null }]);
    });

    it("translates from the session's space when no grant leads to the chat, never reaching another shard", async () => {
        stubChat({ grantOwner: null, thread: null });

        await expect(translateIn(MEMBER, "gone")).resolves.toMatchObject({ translation: "Hallo Welt" });
        expect(modelSpaces).toEqual([{ organizationId: null }]);
        expect(callOnShard).not.toHaveBeenCalled();
    });

    it("refuses with the policy message, and no model call, when the owner's shard cannot be read", async () => {
        stubChat({ grantOwner: OWNER, thread: SHARED_CHAT });
        callOnShard.mockRejectedValue(new Error("shard unavailable"));

        await expect(translateIn(MEMBER, "t1")).rejects.toMatchObject({ code: "BAD_REQUEST", message: ORGANIZATION_MODEL_POLICY_MESSAGE });
        expect(generateText).not.toHaveBeenCalled();
    });
});

describe("translationOutputTokens", () => {
    it("scales with the text and stays within its floor and cap", () => {
        expect(translationOutputTokens("Hi")).toBe(256);
        expect(translationOutputTokens("x".repeat(4000))).toBe(2000);
        expect(translationOutputTokens("x".repeat(20_000))).toBe(MAX_TRANSLATION_OUTPUT_TOKENS);
    });
});

/**
 * A chat on an image or a video model is still a chat: renaming it, archiving it, listing its messages, exporting it and creating one on
 * that model only save or list messages, and never touch a language model, so they must not be refused as "not a text model". A text run
 * on such a model still is. `getAgentForUser` is the real `getAgent` here (with no user preferences, which the harness has no rows for), so
 * a caller that forgets to say it only saves or lists fails.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import { createThread, getThreadExportPage, getThreadMessages, updateThread } from "./functions";
import { NO_SERVICE_FETCH } from "../lib/services";
import getAgent from "./lib/get-agent";

const OWNER = "user-owner";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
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

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("./lib/thread-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/thread-helpers")>()),
        getAgentForUser: async (
            _context: unknown,
            _userId: string,
            model: string,
            _language?: string,
            _rules?: unknown,
            _billed?: string,
            { media }: { media?: boolean } = {},
        ) => await getAgent(model, { gateway: NO_SERVICE_FETCH, media }),
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    // A rename from a sign-in the harness cannot place marks the chat first (`updateThread`).
    registerModule(registry, "agent_others_words_mark", await import("../agent/others-words-mark"));
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "lib_document_history", await import("../lib/document-history"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

const MODELS = [
    ["an image", "fal-ai/nano-banana"],
    ["a video", "fal-ai/bytedance/seedance/v1.5/pro/text-to-video"],
] as const;

const insertThread = async (model: string) =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { model, status: "active", title: "Chat", userId: OWNER }))) as string;

const as = () => harness.withIdentity({ userId: OWNER });

describe.each(MODELS)("a chat on %s model", (_kind, model) => {
    it("is renamed from the header, which sends the chat's own model along", async () => {
        const threadId = await insertThread(model);

        await as().action(updateThread as never, { model, threadId, title: "Renamed" } as never);

        const row = (await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { title: string };

        expect(row.title).toBe("Renamed");
    });

    it("is archived and restored with its own model", async () => {
        const threadId = await insertThread(model);

        await as().action(updateThread as never, { model, status: "archived", threadId } as never);
        await as().action(updateThread as never, { model, status: "active", threadId } as never);

        const row = (await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { status: string };

        expect(row.status).toBe("active");
    });

    it("lists its messages", async () => {
        const threadId = await insertThread(model);
        const page = (await as().query(getThreadMessages as never, { model, paginationOpts: { cursor: null, numItems: 10 }, threadId } as never)) as {
            page: unknown[];
        };

        expect(page.page).toEqual([]);
    });

    it("is exported", async () => {
        const threadId = await insertThread(model);

        await expect(as().query(getThreadExportPage as never, { threadId } as never)).resolves.toBeDefined();
    });

    it("is created", async () => {
        await expect(as().mutation(createThread as never, { model, title: "New" } as never)).resolves.toEqual(expect.any(String));
    });

    it("still refuses a text run on the model, with the clear error", async () => {
        await expect(getAgent(model, { gateway: NO_SERVICE_FETCH })).rejects.toThrow("is not a text model and cannot be used as a chat agent");
    });
});

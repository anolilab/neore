/**
 * A summary the caller asks for runs as a job that opens the thread's context, whose idle notes are read in the run's space when
 * the thread has none of its own. The job is scheduled with the caller's active organization read from their sign-in on the
 * server (`getSessionOrganizationForCap`), and with none for the personal space.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import { generateSummary } from "./functions";

const OWNER = "user-owner";
const HOUR_MS = 60 * 60 * 1000;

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

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "auth_session_organization", await import("../auth/session-organization"));
}, 30_000);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { model: "gpt-4o", status: "active", title: "Plan", userId: OWNER }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

/** Signs the owner in with a session in `organizationId` (`undefined`: the personal space), asks for the summary, and returns the job it scheduled. */
const scheduledSummary = async (organizationId: string | undefined) => {
    await harness.run(async (ctx: any) => {
        if (organizationId) {
            await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: OWNER });
        }

        await ctx.db.insert("session", {
            createdAt: 0,
            token: "token-1",
            updatedAt: 0,
            userId: OWNER,
            ...(organizationId && { activeOrganizationId: organizationId }),
            expiresAt: Date.now() + HOUR_MS,
        });
    });

    const session = await harness.run(async (ctx: any) => await ctx.db.session.findFirst({ where: { token: "token-1" } }));
    const sessionId = (session as { _id: string })._id;

    await harness.withIdentity({ sessionId, userId: OWNER } as never).action(generateSummary as never, { threadId } as never);

    // The summary is the only job the request schedules.
    const [job] = harness.scheduler.list();

    return job?.args;
};

describe("generateSummary", () => {
    it("schedules the summary in the organization of the caller's own session", async () => {
        expect(await scheduledSummary("org-session")).toStrictEqual({ organizationId: "org-session", threadId, userId: OWNER });
    });

    it("says the space is unknown, not personal, when the sign-in names no session the server can place", async () => {
        await harness.withIdentity({ userId: OWNER } as never).action(generateSummary as never, { threadId } as never);

        expect(harness.scheduler.list()[0]?.args).toStrictEqual({ sessionOrganizationUnknown: true, threadId, userId: OWNER });
    });

    it("names no organization for the personal space", async () => {
        expect(await scheduledSummary(undefined)).toStrictEqual({ threadId, userId: OWNER });
    });
});

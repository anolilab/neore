/**
 * The stored language of the app and of mails (`userSettings.appLanguage`): who may write it, when it is left alone, how it is read back,
 * and that the confirmation of a deleted account is written in it although the settings are gone by then.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env, jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { requestAccountDeletion } from "../gdpr/functions";
import { sendDeletionConfirmedEmailAction } from "../gdpr/steps/email-steps";
import schema from "../schema";
import { appLanguageOf, setAppLanguage, userIdOfEmail } from "./language";

const { caller } = vi.hoisted(() => {
    return { caller: { impersonatedBy: null as string | null } };
});

// The signed-in person, as the auth middleware reads them.
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? {
                  activeOrganization: null,
                  email: `${context.auth.userId}@example.com`,
                  impersonatedBy: caller.impersonatedBy,
                  isAdmin: false,
                  name: "A",
                  userId: context.auth.userId,
              }
            : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
// A session signed in a moment ago: a deletion is refused for an older one.
vi.mock("../auth/session", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/session")>()),
        getSession: async () => {
            return { createdAt: Date.now(), impersonatedBy: null };
        },
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

type Handler<R> = { handler: (ctx: any, args: any) => Promise<R> };

const USER = "user-a";
let harness: ReturnType<typeof lunoraTest>;

/** The mutation as a signed-in person calls it: through the real middleware, over the harness's database. */
const setAs = async (user: { impersonatedBy?: string }, language: string) => {
    caller.impersonatedBy = user.impersonatedBy ?? null;

    return await harness.withIdentity({ sessionId: "s-1", userId: USER } as never).mutation(setAppLanguage as never, { language } as never);
};

const settingsRows = async () =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.userSettings.findMany({ limit: 10, where: { userId: USER } });

        return page as { appLanguage?: string; language?: string }[];
    });

beforeEach(() => {
    harness = lunoraTest(schema as never);
    jobsQueueMessages.length = 0;
    env.MAIL_FROM = "Neore <noreply@neore.test>";
});

afterEach(() => {
    harness.close();
});

describe("setAppLanguage", () => {
    it("creates the settings row with the language when there is none", async () => {
        await setAs({}, "de");

        expect(await settingsRows()).toMatchObject([{ appLanguage: "de" }]);
    });

    it("changes it on the row that is there, and never touches the language of the AI's replies", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { appLanguage: "en", language: "French", userId: USER }));

        await setAs({}, "ja");

        const rows = await settingsRows();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ appLanguage: "ja", language: "French" });
    });

    it("writes nothing when the language is already the stored one", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { appLanguage: "pl", userId: USER }));

        const [firstRow] = await settingsRows();
        const before = firstRow as { _creationTime?: number };

        await setAs({}, "pl");

        await expect(settingsRows()).resolves.toHaveProperty("0", before);
    });

    it("writes nothing while an admin acts as the person, whose own browser language is not theirs", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { appLanguage: "pl", userId: USER }));

        await setAs({ impersonatedBy: "admin-1" }, "zh");

        expect(await settingsRows()).toMatchObject([{ appLanguage: "pl" }]);
    });

    it("writes nothing while the account is being deleted", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status: "processing", userEmail: "a@ex.test", userId: USER }),
        );

        await setAs({}, "zh");

        expect(await settingsRows()).toStrictEqual([]);
    });
});

describe("appLanguageOf", () => {
    const read = async (userId = USER) =>
        await harness.run(async (ctx: any) => await (appLanguageOf as unknown as Handler<string | null>).handler(ctx, { userId }));

    it("reads the stored language of a person", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { appLanguage: "pt", userId: USER }));

        expect(await read()).toBe("pt");
    });

    it.each([[undefined], ["xx"], ["../"], ["constructor"], ["Deutsch"]])("is null for a row with %j, and for no row", async (value) => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { ...(value !== undefined && { appLanguage: value }), userId: USER }));

        expect(await read()).toBeNull();
        expect(await read("somebody-else")).toBeNull();
    });

    it("reads a row written before the field existed, with the AI's language set, as none", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { language: "de", userId: USER }));

        expect(await read()).toBeNull();
    });
});

describe("userIdOfEmail", () => {
    it("finds the account of an address whatever its case, and none for another", async () => {
        const id = await harness.run(
            async (ctx: any) => await ctx.db.insert("user", { createdAt: 1, email: "lena@ex.test", emailVerified: false, name: "Lena", updatedAt: 1 }),
        );
        const find = async (email: string) =>
            await harness.run(async (ctx: any) => await (userIdOfEmail as unknown as Handler<string | null>).handler(ctx, { email }));

        expect(await find("lena@ex.test")).toBe(String(id));
        expect(await find(" Lena@Ex.Test ")).toBe(String(id));
        expect(await find("nobody@ex.test")).toBeNull();
    });
});

describe("asking for a deletion", () => {
    const ask = async () => {
        caller.impersonatedBy = null;

        await harness.withIdentity({ sessionId: "s-1", userId: USER } as never).mutation(requestAccountDeletion as never, {} as never);

        return await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.gdprRequests.findMany({ limit: 5, where: { userId: USER } });

            return page as { userLanguage?: string }[];
        });
    };

    it("keeps the stored language on the request, because the settings will be gone when the confirmation is mailed", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { appLanguage: "it", language: "German", userId: USER }));

        expect(await ask()).toMatchObject([{ userLanguage: "it" }]);
    });

    it.each([[undefined], ["xx"], ["../"]])("keeps none when the stored language is %j", async (value) => {
        await harness.run(
            async (ctx: any) => await ctx.db.insert("userSettings", { ...(value !== undefined && { appLanguage: value }), language: "German", userId: USER }),
        );

        const [request] = await ask();

        expect(request).toBeDefined();
        expect(request?.userLanguage).toBeUndefined();
    });

    it("keeps none for an account that never had one stored", async () => {
        const [request] = await ask();

        expect(request?.userLanguage).toBeUndefined();
    });
});

describe("the confirmation of a deleted account", () => {
    const sendFor = async (request: Record<string, unknown> | null, args: Record<string, unknown> = {}) => {
        jobsQueueMessages.length = 0;

        const requestId = request === null ? undefined : await harness.run(async (ctx: any) => await ctx.db.insert("gdprRequests", request));

        await harness.run(
            async (ctx: any) =>
                await (sendDeletionConfirmedEmailAction as unknown as Handler<null>).handler(
                    Object.assign(ctx, {
                        // The action reads the request by its own internal query; here it is the row itself.
                        runQuery: async () => (requestId === undefined ? null : await ctx.db.get("gdprRequests", requestId)),
                    }),
                    { ...(requestId !== undefined && { requestId }), userEmail: "a@ex.test", ...args },
                ),
        );

        return (jobsQueueMessages[0]?.body.args as { message: { html: string; subject: string; text: string } }).message;
    };
    const base = { requestedAt: 1, requestType: "deletion", status: "completed", userEmail: "", userId: USER };

    it.each([
        ["de", "Dein Konto wurde gelöscht"],
        ["fr", "Votre compte a été supprimé"],
        ["zh", "你的账号已删除"],
    ])("is written in the language kept on the request (%s), read after the settings are gone", async (language, subject) => {
        // No `userSettings` row exists: erased before the mail is sent.
        const mail = await sendFor({ ...base, userLanguage: language });

        expect(mail.subject).toBe(subject);
        expect(mail.html).toContain(`lang="${language}"`);
        expect(await settingsRows()).toStrictEqual([]);
    });

    it("prefers the workflow's own copy of the language to the request's", async () => {
        await expect(sendFor({ ...base, userLanguage: "fr" }, { userLanguage: "es" })).resolves.toHaveProperty("subject", "Tu cuenta se ha eliminado");
        await expect(sendFor(null, { userLanguage: "it" })).resolves.toHaveProperty("subject", "Il tuo account è stato eliminato");
    });

    it.each([[undefined], ["xx"], ["../../x"]])("is written in English when the request holds %j", async (language) => {
        const mail = await sendFor({ ...base, ...(language !== undefined && { userLanguage: language }) });

        expect(mail.subject).toBe("Your account has been deleted");
        expect(mail.html).toContain('lang="en"');
    });
});

vi.mock("../lib/cross-shard", () => {
    return { callOnShard: vi.fn() };
});

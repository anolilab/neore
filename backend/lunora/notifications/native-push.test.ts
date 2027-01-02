/**
 * Phone push registration: tokens (register, move between accounts on one phone,
 * unregister, cap, merge, the session a row records), export and erasure.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cascadeDeleteUser } from "../auth/hooks";
import { acquireMergeLease, reassignGlobalRows } from "../lib/account-merge";
import schema from "../schema";
import { isUniqueViolation } from "../lib/error-helpers";
import { getNativePushConfig, registerPushDevice, unregisterPushDevice } from "./native-push";
import { collectNotificationsForExport, deleteUserNotifications } from "./gdpr";
import { deleteIfUnchanged, dropPushDevicesOf, MAX_PUSH_DEVICES_PER_USER, trimPushDevices } from "./push-device-writes";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const USER = "user-a";
const OTHER = "user-b";
const PHONE = "ExponentPushToken[phone-a]";
const SECOND_PHONE = "ExponentPushToken[phone-b]";

let harness: ReturnType<typeof lunoraTest>;

/** Each user's live session, the one their calls carry (the JWT's `sid`). */
let sessions: Record<string, string>;

type Handler<R> = { handler: (ctx: object, args: Record<string, unknown>) => Promise<R> };

const call = async <R>(procedure: unknown, userId: string | null, args: Record<string, unknown>): Promise<R> =>
    await harness.run(
        async (ctx: object) =>
            await (procedure as Handler<R>).handler(
                { ...ctx, auth: { getIdentity: async () => (userId === null ? null : { sessionId: sessions[userId] }), userId } },
                args,
            ),
    );

/** The phone rows of `userId`, newest first. */
const devicesOf = async (userId: string): Promise<{ platform: string; sessionId: string; token: string }[]> =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.pushDevices.findMany({ orderBy: [{ lastSeenAt: "desc" }], where: { userId } });

        return page;
    });

const startSession = async (userId: string, expiresAt = Date.now() + 86_400_000) =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("session", { createdAt: 1, expiresAt, token: `t-${userId}-${String(expiresAt)}`, updatedAt: 1, userId }),
    )) as string;

beforeEach(async () => {
    vi.stubEnv("EXPO_ACCESS_TOKEN", "");
    harness = lunoraTest(schema as never);
    sessions = { [OTHER]: await startSession(OTHER), [USER]: await startSession(USER) };
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("phone push off", () => {
    it("registers nothing and reports push off while the Expo access token is unset", async () => {
        expect(await call(getNativePushConfig, USER, {})).toStrictEqual({ enabled: false });
        expect(await call(registerPushDevice, USER, { platform: "ios", token: PHONE })).toStrictEqual({ registered: false });
        expect(await devicesOf(USER)).toHaveLength(0);
    });
});

describe("phone push tokens", () => {
    beforeEach(() => {
        vi.stubEnv("EXPO_ACCESS_TOKEN", "expo-secret");
    });

    it("stamps the phone with the clock of the request, not the wall clock", async () => {
        const started = 1_700_000_000_000;

        harness.close();
        vi.useFakeTimers({ now: started + 10 * 60_000, toFake: ["Date"] });

        try {
            harness = lunoraTest(schema as never, { now: started });
            sessions = { [USER]: await startSession(USER, started + 86_400_000) };

            await call(registerPushDevice, USER, { platform: "ios", token: PHONE });

            const { page } = await harness.run(async (ctx: any) => await ctx.db.pushDevices.findMany({ where: { userId: USER } }));

            expect(page).toMatchObject([{ createdAt: started, lastSeenAt: started }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("stores the token on sign-in, once however often the app registers it", async () => {
        expect(await call(getNativePushConfig, USER, {})).toStrictEqual({ enabled: true });

        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });

        // Tied to the sign-in that registered it.
        expect(await devicesOf(USER)).toMatchObject([{ platform: "ios", sessionId: sessions[USER], token: PHONE }]);
    });

    it("stores the phone's language for the alert's wording, and drops it when the next registration reports none", async () => {
        await call(registerPushDevice, USER, { language: "de-AT", platform: "ios", token: PHONE });

        expect(await devicesOf(USER)).toMatchObject([{ language: "de-AT", token: PHONE }]);

        await call(registerPushDevice, OTHER, { platform: "ios", token: PHONE });

        const [row] = await devicesOf(OTHER);

        expect(row).not.toHaveProperty("language");
    });

    it("puts the previous account's language and build flag back with its phone when a registration is refused after its write", async () => {
        await call(registerPushDevice, OTHER, { buildsAlert: true, language: "en-GB", platform: "android", token: PHONE });

        // USER's session ends while its registration is on its way: the first check passes, the second does not.
        const live = sessions[USER]!;
        let checks = 0;

        await harness.run(async (ctx: any) => {
            const findFirst = ctx.db.session.findFirst.bind(ctx.db.session);

            vi.spyOn(ctx.db.session, "findFirst").mockImplementation(async (options: any) => {
                if (options.where._id !== live) {
                    return await findFirst(options);
                }

                checks += 1;

                return checks === 1 ? await findFirst(options) : null;
            });

            await (registerPushDevice as unknown as Handler<unknown>).handler(
                {
                    ...ctx,
                    auth: {
                        getIdentity: async () => {
                            return { sessionId: live };
                        },
                        userId: USER,
                    },
                },
                { buildsAlert: false, language: "de-AT", platform: "android", token: PHONE },
            );
        });

        expect(await devicesOf(OTHER)).toMatchObject([{ buildsAlert: true, language: "en-GB", token: PHONE }]);
    });

    it("refuses a language that is not a language tag", async () => {
        await expect(call(registerPushDevice, USER, { language: "../etc", platform: "ios", token: PHONE })).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.language"),
        });
    });

    it("moves the phone to the latest account to register it, so the previous one stops getting its pushes", async () => {
        await call(registerPushDevice, USER, { platform: "android", token: PHONE });
        await call(registerPushDevice, OTHER, { platform: "android", token: PHONE });

        expect(await devicesOf(USER)).toHaveLength(0);
        expect(await devicesOf(OTHER)).toMatchObject([{ sessionId: sessions[OTHER], token: PHONE }]);
    });

    it("gives the phone back to its owner when it registers again, after someone with the token took it", async () => {
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        await call(registerPushDevice, OTHER, { platform: "ios", token: PHONE });
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });

        expect(await devicesOf(OTHER)).toHaveLength(0);
        expect(await devicesOf(USER)).toMatchObject([{ sessionId: sessions[USER], token: PHONE }]);
    });

    it("removes the token on sign-out, and leaves another account's row for it alone", async () => {
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });

        await call(unregisterPushDevice, OTHER, { token: PHONE });
        expect(await devicesOf(USER)).toHaveLength(1);

        await call(unregisterPushDevice, USER, { token: PHONE });
        expect(await devicesOf(USER)).toHaveLength(0);
    });

    it("leaves a newer sign-in's registration alone when an older sign-in's release arrives late", async () => {
        const older = sessions[USER]!;

        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        sessions[USER] = await startSession(USER);
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });

        sessions[USER] = older;
        await call(unregisterPushDevice, USER, { token: PHONE });

        expect(await devicesOf(USER)).toHaveLength(1);
    });

    it("keeps the newest phones past the cap", async () => {
        // Seeded straight into the table: the procedure's rate limit allows fewer calls than the cap.
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < MAX_PUSH_DEVICES_PER_USER; index += 1) {
                await ctx.db.insert("pushDevices", {
                    createdAt: index,
                    lastSeenAt: index,
                    platform: "ios",
                    sessionId: sessions[USER]!,
                    token: `ExponentPushToken[old-${String(index)}]`,
                    userId: USER,
                });
            }
        });

        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        const devices = await devicesOf(USER);
        const tokens = devices.map((device) => device.token);

        expect(tokens).toHaveLength(MAX_PUSH_DEVICES_PER_USER);
        expect(tokens).toContain(PHONE);
        expect(tokens).not.toContain("ExponentPushToken[old-0]");
    });

    it("refuses a token that is not an Expo push token", async () => {
        await expect(call(registerPushDevice, USER, { platform: "ios", token: "f".repeat(64) })).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.token"),
        });
    });

    it("never keeps a phone row for an account whose deletion started while the registration was on its way", async () => {
        const guard = await import("../gdpr/deletion-guard");
        // The first check passes; the deletion has begun by the time the row is written.
        const underway = vi.spyOn(guard, "isAccountDeletionUnderway").mockResolvedValueOnce(false).mockResolvedValueOnce(true);

        expect(await call(registerPushDevice, USER, { platform: "ios", token: PHONE })).toStrictEqual({ registered: false });
        expect(underway).toHaveBeenCalledTimes(2);
        expect(await devicesOf(USER)).toHaveLength(0);
    });

    it("exports every phone row, past the first page", async () => {
        // More rows than one page holds, written straight in: the export must page to the end, not stop at the cap.
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < MAX_PUSH_DEVICES_PER_USER * 2 + 3; index += 1) {
                await ctx.db.insert("pushDevices", {
                    createdAt: index,
                    lastSeenAt: index,
                    platform: "ios",
                    sessionId: sessions[USER]!,
                    token: `ExponentPushToken[p-${String(index)}]`,
                    userId: USER,
                });
            }
        });

        const exported = await harness.run(
            async (ctx: object) =>
                await (collectNotificationsForExport as unknown as Handler<{ pushDevices: unknown[] }>).handler(
                    { ...ctx, auth: { userId: null }, push: { list: async () => [], unregister: async () => undefined } },
                    { userId: USER },
                ),
        );

        expect(exported.pushDevices).toHaveLength(MAX_PUSH_DEVICES_PER_USER * 2 + 3);
    });

    it("exports whether a notification waits for the person, only when it does", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("notifications", { createdAt: 2, outcome: "failure", title: "Review", type: "task", userId: USER, waitsForPerson: true });
            await ctx.db.insert("notifications", { createdAt: 1, outcome: "failure", title: "Broke", type: "task", userId: USER });
        });

        const exported = await harness.run(
            async (ctx: object) =>
                await (collectNotificationsForExport as unknown as Handler<{ notifications: Record<string, unknown>[] }>).handler(
                    { ...ctx, auth: { userId: null }, push: { list: async () => [], unregister: async () => undefined } },
                    { userId: USER },
                ),
        );

        expect(exported.notifications.find((row) => row.title === "Review")).toHaveProperty("waitsForPerson", true);
        expect(exported.notifications.find((row) => row.title === "Broke")).not.toHaveProperty("waitsForPerson");
    });

    it("erases the phones with the account and exports them, with their language, without their tokens", async () => {
        await call(registerPushDevice, USER, { language: "fr-CA", platform: "android", token: PHONE });

        // No browser subscriptions here: the GDPR steps read them through `ctx.push`.
        const withPush = async <R>(procedure: unknown, args: Record<string, unknown>): Promise<R> =>
            await harness.run(
                async (ctx: object) =>
                    await (procedure as Handler<R>).handler(
                        { ...ctx, auth: { userId: null }, push: { list: async () => [], unregister: async () => undefined } },
                        args,
                    ),
            );
        const exported = await withPush<{ pushDevices: unknown[] }>(collectNotificationsForExport, { userId: USER });

        expect(exported.pushDevices).toStrictEqual([{ createdAt: expect.any(Number), language: "fr-CA", platform: "android", updatedAt: expect.any(Number) }]);
        expect(JSON.stringify(exported)).not.toContain(PHONE);

        await withPush(deleteUserNotifications, { userId: USER });

        expect(await devicesOf(USER)).toHaveLength(0);
    });

    it("drops a guest's phones on an account merge instead of moving them, through the module's own writes", async () => {
        // A merge moves rows only into a real account, so the guest folds into one with a `user` row.
        const account = (await harness.run(
            async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "account@example.com", emailVerified: true, name: "account", updatedAt: 0 }),
        )) as string;

        sessions[account] = await startSession(account);
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        await call(registerPushDevice, account, { platform: "android", token: SECOND_PHONE });

        // USER is the guest folding into the account: its phone registers again under the account's own sign-in.
        const { generation } = await call<{ generation: number }>(acquireMergeLease, null, { from: USER, to: account });

        await call(reassignGlobalRows, null, { from: USER, generation, to: account });

        const stored = await harness.run(async (ctx: any) => await ctx.db.pushDevices.findMany({ where: {} }));

        expect(stored.page.map((row: { token: string; userId: string }) => [row.token, row.userId])).toStrictEqual([[SECOND_PHONE, account]]);
    });

    it("drops a deleted guest's phones with the rest of its account (inactive-guest cleanup and the merge's last step)", async () => {
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        await call(cascadeDeleteUser, null, { userId: USER });

        expect(await devicesOf(USER)).toHaveLength(0);
    });

    it("takes its row back when the caller's session was deleted while the registration was on its way (a guest's cascade)", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("session", sessions[USER]);
        });

        expect(await call(registerPushDevice, USER, { platform: "ios", token: PHONE })).toStrictEqual({ registered: false });
        expect(await devicesOf(USER)).toHaveLength(0);
    });

    it("never lets a registration held up on its way overwrite a later sign-in's", async () => {
        await call(registerPushDevice, OTHER, { platform: "ios", token: PHONE });
        // OTHER's row was written after USER's request started.
        await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.pushDevices.findMany({ where: { token: PHONE } });

            await ctx.db.patch("pushDevices", page[0]._id, { lastSeenAt: Date.now() + 60_000 });
        });

        expect(await call(registerPushDevice, USER, { platform: "ios", token: PHONE })).toStrictEqual({ registered: false });
        expect(await devicesOf(OTHER)).toMatchObject([{ sessionId: sessions[OTHER], token: PHONE }]);
    });

    it("refuses a caller whose session expired before writing, so it never takes a phone from a live registration", async () => {
        await call(registerPushDevice, OTHER, { platform: "ios", token: PHONE });
        sessions[USER] = await startSession(USER, Date.now() - 1);

        expect(await call(registerPushDevice, USER, { platform: "ios", token: PHONE })).toStrictEqual({ registered: false });
        expect(await devicesOf(USER)).toHaveLength(0);
        expect(await devicesOf(OTHER)).toMatchObject([{ sessionId: sessions[OTHER], token: PHONE }]);
    });

    it("ties a phone app's registration to its grant's sign-in (`grantSessionId`)", async () => {
        await harness.run(
            async (ctx: object) =>
                await (registerPushDevice as unknown as Handler<unknown>).handler(
                    {
                        ...ctx,
                        auth: {
                            getIdentity: async () => {
                                return { grantSessionId: sessions[USER] };
                            },
                            userId: USER,
                        },
                    },
                    { platform: "android", token: PHONE },
                ),
        );

        expect(await devicesOf(USER)).toMatchObject([{ sessionId: sessions[USER], token: PHONE }]);
    });

    it("gives a phone back to its previous account when the registration that took it is refused after the write", async () => {
        await call(registerPushDevice, OTHER, { platform: "ios", token: PHONE });

        // USER's session ends while its registration is on its way: the first check passes, the second does not.
        const live = sessions[USER]!;
        let checks = 0;

        await harness.run(async (ctx: any) => {
            const findFirst = ctx.db.session.findFirst.bind(ctx.db.session);

            vi.spyOn(ctx.db.session, "findFirst").mockImplementation(async (options: any) => {
                if (options.where._id !== live) {
                    return await findFirst(options);
                }

                checks += 1;

                return checks === 1 ? await findFirst(options) : null;
            });

            await (registerPushDevice as unknown as Handler<unknown>).handler(
                {
                    ...ctx,
                    auth: {
                        getIdentity: async () => {
                            return { sessionId: live };
                        },
                        userId: USER,
                    },
                },
                { platform: "ios", token: PHONE },
            );
        });

        expect(await devicesOf(USER)).toHaveLength(0);
        expect(await devicesOf(OTHER)).toMatchObject([{ sessionId: sessions[OTHER], token: PHONE }]);
    });

    it("does not bring a phone back to an account that signed out while the registration that took it was refused", async () => {
        await call(registerPushDevice, OTHER, { platform: "ios", token: PHONE });

        // Both sessions end while USER's registration is on its way: OTHER signed out, USER's session lapsed.
        const live = sessions[USER]!;
        let checks = 0;

        await harness.run(async (ctx: any) => {
            const findFirst = ctx.db.session.findFirst.bind(ctx.db.session);

            vi.spyOn(ctx.db.session, "findFirst").mockImplementation(async (options: any) => {
                if (options.where._id === live && checks === 0) {
                    checks += 1;

                    return await findFirst(options);
                }

                return null;
            });

            await (registerPushDevice as unknown as Handler<unknown>).handler(
                {
                    ...ctx,
                    auth: {
                        getIdentity: async () => {
                            return { sessionId: live };
                        },
                        userId: USER,
                    },
                },
                { platform: "ios", token: PHONE },
            );
        });

        expect(await devicesOf(USER)).toHaveLength(0);
        expect(await devicesOf(OTHER)).toHaveLength(0);
    });

    it("treats only a unique-index refusal as two registrations of one phone racing", () => {
        expect(isUniqueViolation(Object.assign(new Error('unique constraint violation on "pushDevices"'), { kind: "unique" }))).toBe(true);
        expect(isUniqueViolation(new Error("D1_ERROR: UNIQUE constraint failed: pushDevices.token"))).toBe(true);
        expect(isUniqueViolation(new Error("D1_ERROR: network connection lost"))).toBe(false);
        expect(isUniqueViolation(Object.assign(new Error("optimistic concurrency conflict"), { kind: "occ" }))).toBe(false);
    });

    it("registers nothing for a call that carries no session", async () => {
        sessions = {};

        expect(await call(registerPushDevice, USER, { platform: "ios", token: PHONE })).toStrictEqual({ registered: false });
        expect(await devicesOf(USER)).toHaveLength(0);
    });
});

describe("pushDevices writes", () => {
    /** A table whose rows another registration refreshes between the read and the delete. */
    const racingDb = (rows: { _id: string; lastSeenAt: number; userId: string }[]) => {
        const deleted: string[] = [];

        return {
            db: {
                delete: vi.fn(async (_table: string, id: string) => {
                    deleted.push(id);
                }),
                pushDevices: {
                    findFirst: vi.fn(async ({ where }: { where: { _id: string } }) => {
                        const row = rows.find((candidate) => candidate._id === where._id)!;

                        // `r0` registered again (seen later), `r1` was taken over by another account.
                        if (row._id === "r0") {
                            return { ...row, lastSeenAt: row.lastSeenAt + 1 };
                        }

                        return row._id === "r1" ? { ...row, userId: OTHER } : row;
                    }),
                    findMany: vi.fn(async () => {
                        return { page: rows.filter((row) => !deleted.includes(row._id)) };
                    }),
                },
            },
            deleted,
        };
    };

    it("skips a row that registered again or changed owner after the first read", async () => {
        const rows = ["r0", "r1", "r2"].map((id, index) => {
            return { _id: id, lastSeenAt: index, userId: USER };
        });
        const { db, deleted } = racingDb(rows);

        expect(await dropPushDevicesOf(db as never, USER)).toBe(1);
        expect(deleted).toStrictEqual(["r2"]);
    });

    it("keeps a row the same phone registered again under a new session in the same millisecond", async () => {
        const read = { _id: "r9", lastSeenAt: 5, sessionId: "s-old", userId: USER };
        const db = {
            delete: vi.fn(),
            pushDevices: {
                findFirst: vi.fn(async () => {
                    return { ...read, sessionId: "s-new" };
                }),
            },
        };

        expect(await deleteIfUnchanged(db as never, read as never)).toBe(false);
        expect(db.delete).not.toHaveBeenCalled();
    });

    it("trims past the cap without deleting a phone that registered again meanwhile", async () => {
        // Newest first, as the trim reads them: the excess is r0 (refreshed since the read) and r1 (taken over).
        const rows = [
            ...Array.from({ length: MAX_PUSH_DEVICES_PER_USER }, (_, index) => {
                return { _id: `keep-${String(index)}`, lastSeenAt: 100 - index, userId: USER };
            }),
            { _id: "r0", lastSeenAt: 1, userId: USER },
            { _id: "r1", lastSeenAt: 0, userId: USER },
        ];
        const { db, deleted } = racingDb(rows);

        expect(await trimPushDevices(db as never, USER)).toBe(0);
        expect(deleted).toHaveLength(0);
        // A skip means the count may still be over the cap: the trim reads again (a bounded number of times).
        expect(db.pushDevices.findMany.mock.calls.length).toBeGreaterThan(1);
    });
});

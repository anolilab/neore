/** A caller with a session row, for what is handed only to a live sign-in (`lunora/auth/lib/live-sign-in.ts`). */
import type { lunoraTest } from "@lunora/testing";

type Harness = ReturnType<typeof lunoraTest>;

/** Past every clock a suite pins. */
const FAR = Date.UTC(9000, 0);

const sessions = new WeakMap<Harness, Map<string, Promise<string>>>();

const insertSession = async (harness: Harness, userId: string): Promise<string> =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("session", { createdAt: 1, expiresAt: FAR, token: `token-of-${userId}`, updatedAt: 1, userId }),
    )) as string;

/** The one session the person has in this harness, made at the first call. */
export const sessionOf = async (harness: Harness, userId: string): Promise<string> => {
    const known = sessions.get(harness) ?? new Map<string, Promise<string>>();

    sessions.set(harness, known);

    const session = known.get(userId) ?? insertSession(harness, userId);

    known.set(userId, session);

    return await session;
};

/** Calls as `userId`, signed in on the web. A suite that needs no session calls through `harness.withIdentity`. */
export const signedIn = (harness: Harness, userId: string) => {
    const caller = async () => harness.withIdentity({ sessionId: await sessionOf(harness, userId), userId } as never);

    return {
        action: async (procedure: never, args: never): Promise<unknown> => {
            const as = await caller();

            return await as.action(procedure, args);
        },
        mutation: async (procedure: never, args: never): Promise<unknown> => {
            const as = await caller();

            return await as.mutation(procedure, args);
        },
        query: async (procedure: never, args: never): Promise<unknown> => {
            const as = await caller();

            return await as.query(procedure, args);
        },
        /** Runs `work` as a procedure of this caller's would: an internal function it calls sees the same caller. */
        run: async <T>(work: (ctx: any) => Promise<T>): Promise<T> => {
            const as = await caller();

            return (await as.run(work)) as T;
        },
    };
};

/**
 * A caller as `userId` from a live sign-in not their own (`lunora/auth/lib/caller-session.ts#callerSessionNotOwn`): a browser extension's
 * grant, or an admin's session acting as them.
 */
export const signedInNotOwn = async (harness: Harness, userId: string, kind: "extension" | "impersonating") =>
    await signedInWith(harness, userId, kind === "extension" ? { clientGrant: "extension" } : { impersonatedBy: "admin-1" });

/** A caller as `userId` from a live sign-in with these fields on its row: one with a `clientGrant` is an app's (the phone's is `mobile`). */
export const signedInWith = async (harness: Harness, userId: string, fields: { clientGrant?: string; impersonatedBy?: string }) => {
    const signIn = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", {
                createdAt: 1,
                expiresAt: FAR,
                token: `token-${fields.clientGrant ?? "web"}-of-${userId}-${String(Math.random())}`,
                updatedAt: 1,
                userId,
                ...fields,
            }),
    )) as string;

    return harness.withIdentity((fields.clientGrant === undefined ? { sessionId: signIn, userId } : { grantSessionId: signIn, userId }) as never);
};

/** `db`, except that a sign-in cannot be read. */
export const withoutSessions = (db: object): object =>
    new Proxy(db, {
        get: (target, name) =>
            name === "session"
                ? {
                      findFirst: async () => {
                          throw new Error("D1 is away");
                      },
                  }
                : (Reflect.get(target, name) as unknown),
    });

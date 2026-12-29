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

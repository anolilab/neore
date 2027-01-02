/**
 * Who may make tasks run, and what each round costs them.
 *
 * A task round is a full headless agent run plus a verifier call, started with
 * nobody watching — so it answers to the same limits as a chat message and some
 * of its own:
 *
 * - An anonymous account cannot own or run tasks. Chat pins anonymous users to a
 *   free model; a task names its own, so the only safe answer is no.
 * - Every round is charged to the chat daily message limit (`chat/dailyText`)
 *   AND to a tasks-only daily ceiling (`tasks/dailyRuns`), so a recurring task
 *   can neither bypass the first nor spend all of it.
 * - Admins are exempt, as they are in chat.
 *
 * The account is read from the `user` row, not the session: rounds run from the
 * scheduler, where there is no session, and `SessionUser` does not carry
 * `isAnonymous` anyway. The tier is the plan of a run with no session: the user's
 * own Pro, or any organization of theirs on a paid tier (`auth/lib/plan.ts`).
 */
import { LunoraError } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getUser } from "../auth/lib/better-auth-queries";
import { readRunPlanOf } from "../auth/lib/plan";
import { isAccountClosed } from "../organization-security/access-rows";
import { createRatelimit, getUserTier, type RateLimitKey } from "../lib/rate-limiter";

export interface TaskAccount {
    isAdmin: boolean;
    isAnonymous: boolean;
    /** Suspended, or closed by an organization's directory: nothing runs for it. */
    isClosed: boolean;
    tier: "free" | "premium";
}

export const ACCOUNT_CLOSED_MESSAGE = "Your account is closed.";

/** `data.code` of a start refused with {@link ACCOUNT_CLOSED_MESSAGE}: the account may open again, so whoever asked is not blamed for it. */
export const ACCOUNT_CLOSED_CODE = "ACCOUNT_CLOSED";

export const ANONYMOUS_TASKS_MESSAGE = "Tasks need an account. Sign up to create and run tasks.";

/** The account behind `userId`, or `null` when the user no longer exists. */
export const loadTaskAccount = async (ctx: QueryCtx, userId: string): Promise<TaskAccount | null> => {
    const user = await getUser(ctx, userId);

    if (!user) {
        return null;
    }

    return {
        isAdmin: user.role === "admin",
        isAnonymous: user.isAnonymous === true,
        isClosed: await isAccountClosed(ctx, userId),
        tier: getUserTier({ plan: await readRunPlanOf(ctx, user) }) === "premium" ? "premium" : "free",
    };
};

export const ACCOUNT_GONE_MESSAGE = "Your account no longer exists.";

/** Why `account` may not use tasks, or `undefined` when it may. */
export const taskAccessProblem = (account: TaskAccount | null, anonymousMessage: string = ANONYMOUS_TASKS_MESSAGE): string | undefined => {
    if (!account) {
        return ACCOUNT_GONE_MESSAGE;
    }

    if (account.isClosed) {
        return ACCOUNT_CLOSED_MESSAGE;
    }

    return account.isAnonymous ? anonymousMessage : undefined;
};

/** The account for work of another kind that runs without the person, or why it may not start: {@link taskAccessProblem} in that kind's words for a guest. */
export const admitAccount = async (ctx: QueryCtx, userId: string, anonymousMessage: string): Promise<{ account: TaskAccount } | { problem: string }> => {
    const account = await loadTaskAccount(ctx, userId);

    if (!account) {
        return { problem: ACCOUNT_GONE_MESSAGE };
    }

    const problem = taskAccessProblem(account, anonymousMessage);

    return problem === undefined ? { account } : { problem };
};

/** For the public procedures that create or start a task: FORBIDDEN for an anonymous account. */
export const requireTaskAccount = async (ctx: QueryCtx, userId: string): Promise<TaskAccount> => {
    const admitted = await admitAccount(ctx, userId, ANONYMOUS_TASKS_MESSAGE);

    if ("problem" in admitted) {
        throw new LunoraError("FORBIDDEN", admitted.problem);
    }

    return admitted.account;
};

/**
 * The daily limits one round is charged against, in the order they are reported. A `chat` round (a model call
 * made on the user's behalf in a conversation, such as an agent-switch summary) is not a task run, so it spends
 * the chat allowance alone.
 */
export const roundQuotaKeys = (account: TaskAccount, kind: "chat" | "task" = "task"): RateLimitKey[] => {
    if (account.isAdmin) {
        return [];
    }

    return kind === "chat" ? [`chat/dailyText:${account.tier}`] : [`chat/dailyText:${account.tier}`, `tasks/dailyRuns:${account.tier}`];
};

export const DAILY_LIMIT_MESSAGE = "You've reached your daily limit for task runs. Run the task again tomorrow.";

/** The same, of a run the schedule asked for: the person has nothing to do. */
export const DAILY_LIMIT_SCHEDULE_MESSAGE = "You've reached your daily limit for task runs. This task runs again at its next time, once there is room.";

/** Whether every daily limit still has room for one round — a read, nothing is consumed. */
export const hasRoundAllowance = async (ctx: Pick<QueryCtx, "db">, userId: string, account: TaskAccount, kind: "chat" | "task" = "task"): Promise<boolean> => {
    for (const key of roundQuotaKeys(account, kind)) {
        const { remaining } = await createRatelimit(key, ctx.db as never).getRemaining(userId);

        if (remaining < 1) {
            return false;
        }
    }

    return true;
};

/**
 * Charges one round to every daily limit, or none: all are checked before any is
 * consumed, so a round refused by one limit does not spend the others. Returns
 * `false` when a limit is exhausted.
 */
export const chargeRound = async (ctx: MutationCtx, userId: string, account: TaskAccount, kind: "chat" | "task" = "task"): Promise<boolean> => {
    if (!(await hasRoundAllowance(ctx, userId, account, kind))) {
        return false;
    }

    const limiters = roundQuotaKeys(account, kind).map((key) => createRatelimit(key, ctx.db as never));

    for (const limiter of limiters) {
        const { ok } = await limiter.limit(userId);

        if (!ok) {
            return false;
        }
    }

    return true;
};

/**
 * Charges one round as {@link chargeRound} does, for a turn whose charge may have to be given back ({@link refundRoundKeys}): the keys it took and
 * when their windows end, or `undefined` when a limit is exhausted. The window each limit is in is read BEFORE the charge and again after it: the
 * limiter's result names no window, and a rollover between the charge and a later read would record the new window's end. The earlier end is kept,
 * so a refund is paid only while a window both reads agree on is current, and never credits a later day.
 */
export const chargeRefundableRound = async (
    ctx: MutationCtx,
    userId: string,
    account: TaskAccount,
    kind: "chat" | "task" = "task",
): Promise<{ keys: RateLimitKey[]; windowEnds: number[] } | undefined> => {
    const keys = roundQuotaKeys(account, kind);
    const endsBefore = await roundWindowEnds(ctx, userId, keys);

    if (!(await chargeRound(ctx, userId, account, kind))) {
        return undefined;
    }

    const endsAfter = await roundWindowEnds(ctx, userId, keys);

    return { keys, windowEnds: endsBefore.map((end, index) => Math.min(end, endsAfter[index] ?? end)) };
};

/** When the window each of the limits is in now ends, in the order of `keys`: read right after a charge, it is the end of the window the charge came from. */
export const roundWindowEnds = async (ctx: Pick<MutationCtx, "db">, userId: string, keys: ReadonlyArray<string>): Promise<number[]> => {
    const ends: number[] = [];

    for (const key of keys) {
        const { reset } = await createRatelimit(key, ctx.db as never).getRemaining(userId);

        ends.push(reset);
    }

    return ends;
};

/** When every daily limit of this user's rounds is renewed. */
export const dailyLimitEndsAt = async (ctx: MutationCtx, userId: string): Promise<number> => {
    const account = await loadTaskAccount(ctx, userId);

    return Math.max(ctx.now, ...(account === null ? [] : await roundWindowEnds(ctx, userId, roundQuotaKeys(account))));
};

/**
 * Gives back one unit to each of the named limits that is still in the window the charge came from: the exact keys a charge took
 * (`roundQuotaKeys` at the time), not a set derived again from the account now, and only while that window has not ended (`windowEnds`,
 * from {@link roundWindowEnds}), since the limiter's refund names no window and would otherwise credit a later one. A limit whose window
 * end is not known is refunded as before: the limiter leaves a window that has rolled over alone.
 */
export const refundRoundKeys = async (
    ctx: MutationCtx,
    userId: string,
    keys: ReadonlyArray<string>,
    windowEnds?: ReadonlyArray<number>,
    now: number = ctx.now,
): Promise<void> => {
    for (const [index, key] of keys.entries()) {
        const end = windowEnds?.[index];

        if (end !== undefined && end <= now) {
            continue;
        }

        await createRatelimit(key, ctx.db as never).refund(userId);
    }
};

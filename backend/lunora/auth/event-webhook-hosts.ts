/**
 * The account's approved callback hosts for Events webhooks (`public-api/events-webhook.ts`). A subscription is accepted only
 * when its host is on this list. The owner adds and removes hosts in the app, behind their session, and an API key cannot: a
 * client cannot approve the host it wants events sent to.
 *
 * The table belongs to this module, so the owner's writes sit next to the other account settings. The Events code reads it
 * through `isHostApproved`, and writes nothing. Removing a host ends the owner's subscriptions on it (`endSubscriptionsOfHost`).
 */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { hasAccountMove, isAccountImporting, isErasing } from "../lib/account-moves";
import { onOwnShard } from "../lib/own-shard";
import { endSubscriptionsOfHost } from "../public-api/event-webhook-end";
import { MAX_APPROVED_HOSTS, MAX_LISTED_APPROVED_HOSTS, normalizeApprovedHost } from "../public-api/events-webhook";

/** Whether `host` is on `userId`'s approved list. The only read the Events code makes of this table. */
export const isHostApproved = async (ctx: Pick<QueryCtx, "db">, userId: string, host: string): Promise<boolean> => {
    // From the primary: a host removed a moment ago must not still pass on a replica that has not seen the removal.
    const row = await ctx.db.eventWebhookHosts.findFirst({ consistency: "primary", where: { host, userId } });

    return row !== null && row !== undefined;
};

/** The router's pre-check, run on the owner's shard before any DNS lookup. */
export const hostApproved = internalQuery
    .input({ host: v.string(), userId: v.string() })
    .output(v.object({ approved: v.boolean() }))
    .query(async ({ args, ctx }) => {
        return { approved: await isHostApproved(ctx, args.userId, args.host) };
    });

/**
 * One page of the owner's approval rows, oldest first. A merge can leave more rows than one page holds, so the caller reads on from
 * `continueCursor` until `isDone`: every approved host is listed, and so can be removed.
 */
export const listEventWebhookHosts = authQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.optional(v.union(v.string(), v.null())),
            hosts: v.array(v.object({ createdAt: v.number(), host: v.string() })),
            isDone: v.boolean(),
        }),
    )
    .query(async ({ args, ctx }) => {
        // Off the owner's shard the rows are not there, so an empty list would read as "no hosts": refuse instead, as add and remove do.
        if (!onOwnShard(ctx.user.userId)) {
            throw new LunoraError("FORBIDDEN", "Callback hosts are listed on your own account only.");
        }

        if (args.userId !== ctx.user.userId) {
            throw new LunoraError("FORBIDDEN", "Callback hosts are listed for the signed-in account only.");
        }

        const { continueCursor, isDone, page } = await ctx.db.eventWebhookHosts.findMany({
            cursor: args.cursor ?? null,
            limit: MAX_LISTED_APPROVED_HOSTS,
            orderBy: [{ createdAt: "asc" }],
            where: { userId: ctx.user.userId },
        });

        return {
            continueCursor,
            hosts: page.map((row) => {
                return { createdAt: row.createdAt, host: row.host };
            }),
            isDone,
        };
    });

/** Records that the owner removed this host: a merge that resumes after the removal skips it instead of copying the approval back. */
const recordRevocation = async (context: Pick<MutationCtx, "db">, userId: string, host: string, now: number): Promise<void> => {
    const { page } = await context.db.eventWebhookRevocations.findMany({ consistency: "primary", where: { host, userId } });

    if (page.length === 0) {
        await context.db.insert("eventWebhookRevocations", { createdAt: now, host, userId });
    }
};

/** Approving a host again takes precedence over its removal: the revocation goes, so a merge may copy the approval back. */
const clearRevocation = async (context: Pick<MutationCtx, "db">, userId: string, host: string): Promise<void> => {
    const { page } = await context.db.eventWebhookRevocations.findMany({ consistency: "primary", where: { host, userId } });

    for (const row of page) {
        await context.db.delete("eventWebhookRevocations", row._id);
    }
};

/**
 * Approves a host. Idempotent: an approved host is answered as it is. The shard's input gate serializes the check and the
 * insert, so two adds of one host cannot both insert.
 */
export const addEventWebhookHost = authMutation
    .input({ host: v.string().max(253), userId: v.string().max(MAX_LENGTH.id) })
    .use(rateLimit("eventWebhookHosts/update"))
    .output(v.object({ host: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        // An admin acting as the owner must not change the list that authorizes where events are sent.
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Callback hosts cannot be approved while impersonating");
        }

        if (args.userId !== context.user.userId) {
            throw new LunoraError("FORBIDDEN", "Callback hosts are saved for the signed-in account only.");
        }

        if (!onOwnShard(context.user.userId)) {
            throw new LunoraError("FORBIDDEN", "Callback hosts are saved on your own account only.");
        }

        const host = normalizeApprovedHost(args.host);

        if (host === null) {
            throw new LunoraError("INVALID_INPUT", "Enter a host name such as hooks.example.com, without a scheme, port or path.", {
                data: { code: "INVALID_HOST" },
            });
        }

        const { userId } = context.user;

        // The erasing marker refuses a new approval, so the erasure's host drain finishes instead of racing a host approved meanwhile.
        if (await isErasing(context, userId)) {
            throw new LunoraError("FORBIDDEN", "This account is being deleted, so no callback host can be approved.", {
                data: { code: "ACCOUNT_DELETING" },
            });
        }

        // A merge clears this account's host rows once it has copied them, so an approval made meanwhile would not last.
        if (await hasAccountMove(context, userId, "merging")) {
            throw new LunoraError("FORBIDDEN", "This account is being merged, so no callback host can be approved.", {
                data: { code: "ACCOUNT_MERGING" },
            });
        }

        await clearRevocation(context, userId, host);

        if (await isHostApproved(context, userId, host)) {
            return { host };
        }

        // A merge can leave one host in two rows, so the cap counts the distinct host names the owner approves.
        const { page } = await context.db.eventWebhookHosts.findMany({ limit: MAX_LISTED_APPROVED_HOSTS, where: { userId } });

        if (new Set(page.map((row) => row.host)).size >= MAX_APPROVED_HOSTS) {
            throw new LunoraError("INVALID_INPUT", `An account can approve up to ${String(MAX_APPROVED_HOSTS)} hosts.`, {
                data: { code: "HOST_LIMIT" },
            });
        }

        await context.db.insert("eventWebhookHosts", { createdAt: context.now, host, userId });
        context.log.event("eventWebhookHosts.add", {});

        return { host };
    });

/**
 * Removes a host from the list. Idempotent. The owner's subscriptions on the host are ended with it (row deleted first, queued
 * deliveries drained by the sweep), with no `terminated` notice: the owner removed the host. The delivery check of the list still
 * holds as a backstop.
 */
export const removeEventWebhookHost = authMutation
    .input({ approvedAt: v.optional(v.number()), host: v.string().max(253), userId: v.string().max(MAX_LENGTH.id) })
    .use(rateLimit("eventWebhookHosts/update"))
    .output(v.object({ approvedAt: v.optional(v.number()), removed: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Callback hosts cannot be removed while impersonating");
        }

        if (args.userId !== context.user.userId) {
            throw new LunoraError("FORBIDDEN", "Callback hosts are removed for the signed-in account only.");
        }

        // An erasure has begun: a revocation written now would outlive the settings purge.
        if (await isErasing(context, context.user.userId)) {
            throw new LunoraError("FORBIDDEN", "This account is being deleted, so no callback host can be removed.", {
                data: { code: "ACCOUNT_DELETING" },
            });
        }

        // A merge copies this account's approvals to the new account, and a merge into this account copies approvals in: a removal made
        // meanwhile would be undone by either copy.
        if ((await hasAccountMove(context, context.user.userId, "merging")) || (await isAccountImporting(context, context.user.userId, context.now))) {
            throw new LunoraError("FORBIDDEN", "Callback hosts cannot be removed while the account is being merged.", {
                data: { code: "ACCOUNT_MERGING" },
            });
        }

        if (!onOwnShard(context.user.userId)) {
            throw new LunoraError("FORBIDDEN", "Callback hosts are saved on your own account only.");
        }

        const host = normalizeApprovedHost(args.host);

        if (host === null) {
            return { removed: false };
        }

        // The owner saw the approval made at `approvedAt`: one added after it (the host was removed and approved again elsewhere) is
        // not theirs to confirm, so nothing is removed. A merge can leave more rows than one page holds, so every page is read.
        const { approvedAt } = args;

        if (approvedAt !== undefined) {
            let cursor: string | null = null;
            let newest = -Infinity;

            for (;;) {
                const { continueCursor, isDone, page }: { continueCursor: string | null; isDone: boolean; page: { createdAt: number }[] } =
                    await context.db.eventWebhookHosts.findMany({
                        consistency: "primary",
                        cursor,
                        limit: MAX_LISTED_APPROVED_HOSTS,
                        where: { host, userId: context.user.userId },
                    });

                for (const row of page) {
                    newest = Math.max(newest, row.createdAt);
                }

                if (isDone || page.length === 0 || continueCursor === null) {
                    break;
                }

                cursor = continueCursor;
            }

            // The newest time is reported so the owner can confirm once more with what they now know.
            if (newest > approvedAt) {
                context.log.event("eventWebhookHosts.remove", { removed: false });

                return { approvedAt: newest, removed: false };
            }
        }

        // Every row of the host: a merge can leave one host in two rows, and removing only one would leave it approved.
        // From the primary: a duplicate row a replica has not seen would stay, and the host would still be approved. A merge can leave
        // more rows than one page holds, so read again from the start until none is left: deleted rows drop out of the next read.
        let removed = false;

        for (;;) {
            const { isDone, page } = await context.db.eventWebhookHosts.findMany({
                consistency: "primary",
                limit: MAX_LISTED_APPROVED_HOSTS,
                where: { host, userId: context.user.userId },
            });

            for (const row of page) {
                await context.db.delete("eventWebhookHosts", row._id);
            }

            removed ||= page.length > 0;

            if (isDone || page.length === 0) {
                break;
            }
        }

        if (removed) {
            // A revocation is written only for a host that was approved: only then is there an approval a merge that resumes or runs
            // later could copy back, and it skips the host instead.
            await recordRevocation(context, context.user.userId, host, context.now);
            await endSubscriptionsOfHost(context, context.user.userId, host, context.now);
        }

        context.log.event("eventWebhookHosts.remove", { removed });

        return { removed };
    });

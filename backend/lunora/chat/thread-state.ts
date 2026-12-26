/**
 * The OWNER's own state on a thread: whether they have seen the latest reply, and
 * whether the thread is snoozed out of their active list. The row is shared with
 * grantees, so every procedure here is owner-only and none touches `updatedAt`
 * (the lists sort by it). Writes go through `agent/table-writes.ts`.
 */
import { LunoraError, v } from "lunorash/server";

import { markThreadUnreadAt, markThreadViewedAt, patchThread, setThreadSnooze } from "../agent/table-writes";
import { requireOwnedThreadIgnoringLock } from "../agent/thread-read-access";
import { internalMutation } from "../_generated/server";
import { policyOrganizationOf, readRunPolicy } from "../auth/lib/run-settings";
import { MODE_ABOVE_CEILING_CODE, maxThreadModeOf, modeAboveCeilingMessage, refusesModeSave } from "../auth/lib/thread-mode-ceiling";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { throwBadRequest } from "../lib/error-helpers";
import { snoozeUntilPullRequestChange } from "../source-control/pr-snooze";
import { COMPARISON_COLUMN_MODE_CODE, SUPERVISED_BY_LEAD_CODE } from "./lib/thread-permission-mode";
import { isSnoozeInRange, snoozeChoiceStamp, snoozeLengthLog, UNTIL_PULL_REQUEST_CHANGE } from "./lib/thread-state-logic";
import { effectiveModeOfThread, isComparisonColumn, isHeldByLead } from "./tool-permissions";

/** Marks the thread's latest reply as seen. A no-op unless a reply is newer than the last view. */
export const markThreadViewed = authMutation
    .use(rateLimit("chat/markViewed"))
    .input({ threadId: v.id("threads") })
    .output(v.object({ updated: v.boolean() }))
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);
        const updated = await markThreadViewedAt(context.db, thread, context.now);

        context.log.event("chat.mark_thread_viewed", { updated });

        return { updated };
    });

/** Marks the thread's latest reply as not seen, so the thread shows as unread again. A no-op when it has no reply or is unread already. */
export const markThreadUnread = authMutation
    .use(rateLimit("chat/markViewed"))
    .input({ threadId: v.id("threads") })
    .output(v.object({ updated: v.boolean() }))
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);
        const updated = await markThreadUnreadAt(context.db, thread);

        context.log.event("chat.mark_thread_unread", { updated });

        return { updated };
    });

/**
 * Hides the thread from the owner's active list until `until`, until they wake it (`SNOOZE_NO_END`), or until a pull request linked to it
 * changes (`UNTIL_PULL_REQUEST_CHANGE`, refused with `reason: "no_open_pull_request"` when it has no open one). `chosenAt` orders the
 * choice (`snoozeChoiceStamp`). A choice older than the thread's newest one, or than a wake, is dropped before the range check (a stale
 * queued write is not an error) and returns `applied: false`.
 */
export const snoozeThread = authMutation
    .use(rateLimit("chat/update"))
    .input({
        chosenAt: v.optional(v.number().check((value) => Number.isFinite(value), { message: "Invalid choice time" })),
        threadId: v.id("threads"),
        until: v.union(
            v.number().check((value) => Number.isFinite(value), { message: "Invalid snooze time" }),
            v.literal("pullRequestChange"),
        ),
    })
    .output(v.object({ applied: v.boolean(), reason: v.optional(v.literal("no_open_pull_request")) }))
    .mutation(async ({ args: { chosenAt, threadId, until }, ctx: context }) => {
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);
        const stamp = snoozeChoiceStamp(chosenAt, context.now);

        if (thread.snoozeChosenAt !== undefined && stamp < thread.snoozeChosenAt) {
            context.log.event("chat.snooze_dropped", { reason: "stale" });

            return { applied: false };
        }

        if (until === UNTIL_PULL_REQUEST_CHANGE) {
            const outcome = await snoozeUntilPullRequestChange(context, thread, stamp);

            context.log.event("chat.snooze_until_pull_request", { outcome });

            return outcome === "no_open_pull_request" ? { applied: false, reason: outcome } : { applied: outcome === "applied" };
        }

        if (!isSnoozeInRange(until, context.now)) {
            return throwBadRequest("A snooze must end in the future, within a year");
        }

        await setThreadSnooze(context.db, thread, until, stamp);

        context.log.event("chat.snooze_thread", snoozeLengthLog(until, context.now));

        return { applied: true };
    });

/** Brings a snoozed thread back to the active list. A choice older than the thread's newest one (`snoozeChoiceStamp`) returns `applied: false`. */
export const unsnoozeThread = authMutation
    .use(rateLimit("chat/update"))
    .input({
        chosenAt: v.optional(v.number().check((value) => Number.isFinite(value), { message: "Invalid choice time" })),
        threadId: v.id("threads"),
    })
    .output(v.object({ applied: v.boolean() }))
    .mutation(async ({ args: { chosenAt, threadId }, ctx: context }) => {
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);
        const applied = await setThreadSnooze(context.db, thread, undefined, snoozeChoiceStamp(chosenAt, context.now));

        context.log.event(applied ? "chat.unsnooze_thread" : "chat.unsnooze_dropped", { wasSnoozed: thread.snoozedUntil !== undefined });

        return { applied };
    });

/**
 * Carries a mode onto a thread the owner just made from one of their own (a branch), or from their bot (`bots.permissionMode`).
 * Internal: the caller has checked the owner of the source thread or bot, so this writes without a second check. A thread made from a host thread has no mode and is not sent here.
 * `sourceThreadId`: a copy of a sub-agent's chat that its lead holds at `supervised` starts supervised, whatever the chat stores.
 */
export const copyThreadPermissionMode = internalMutation
    .input({
        mode: v.optional(v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"))),
        sourceThreadId: v.optional(v.id("threads")),
        threadId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const thread = threadId ? await ctx.db.threads.findFirst({ where: { _id: threadId } }) : null;

        const held = args.sourceThreadId !== undefined && thread?.userId !== undefined && (await isHeldByLead(ctx, args.sourceThreadId, thread.userId));
        const mode = held ? ("supervised" as const) : args.mode;

        if (thread && mode !== undefined && thread.permissionMode !== mode) {
            await patchThread(ctx.db, thread._id, { permissionMode: mode });
        }

        return null;
    });

/**
 * Sets how much of a cloud thread's runs the owner leaves unasked. A host thread keeps its own approval rules, so it
 * has no mode to set. Takes effect on the next run; a run paused for approval applies the mode it finds when it resumes.
 */
export const setThreadPermissionMode = authMutation
    .use(rateLimit("chat/update"))
    .input({
        mode: v.union(v.literal("supervised"), v.literal("auto"), v.literal("full")),
        threadId: v.id("threads"),
    })
    .output(v.null())
    .mutation(async ({ args: { mode, threadId }, ctx: context }) => {
        // `full` lets the owner's tools run unasked: an admin acting as the owner must not widen what the owner's runs may do.
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "The permission mode cannot be changed while impersonating");
        }

        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);

        if (thread.runner === "host") {
            return throwBadRequest("A host thread has no permission mode");
        }

        // A column's runs take its comparison's mode, so a mode saved here would never apply: it is changed on the comparison instead.
        if (await isComparisonColumn(context, thread._id)) {
            // Typed, so the client tells this refusal (nothing changed) from a save that failed.
            throw new LunoraError("BAD_REQUEST", "A comparison column takes its comparison's mode: change the mode on the comparison", {
                data: { code: COMPARISON_COLUMN_MODE_CODE },
            });
        }

        // Before the check for a repeat: a wider mode stored earlier does not apply either, and the person is told. Lowering it goes through.
        if (mode !== "supervised" && !(thread.permissionMode === "full" && mode === "auto") && (await isHeldByLead(context, thread._id, context.user.userId))) {
            throw new LunoraError("BAD_REQUEST", "The chat that started this one is supervised, so this one is too: change the mode there", {
                data: { code: SUPERVISED_BY_LEAD_CODE },
            });
        }

        // A save that repeats the stored mode changes nothing, so it reads no policy and cannot trip on a ceiling.
        if (thread.permissionMode === mode) {
            return null;
        }

        // A save that RAISES a mode above the organization's ceiling would never apply (`effectiveModeOfThread`), so it is refused, not
        // stored. One that lowers the stored mode always goes through, even when the policy cannot be read. A ceiling never rewrites a
        // stored mode.
        const ceiling = maxThreadModeOf(
            await readRunPolicy(context, thread.userId ?? context.user.userId, policyOrganizationOf(thread, context.user.activeOrganization?.id)),
        );

        if (ceiling !== undefined && refusesModeSave(mode, thread.permissionMode, ceiling)) {
            throw new LunoraError("FORBIDDEN", modeAboveCeilingMessage(ceiling), { data: { code: MODE_ABOVE_CEILING_CODE } });
        }

        await patchThread(context.db, thread._id, { permissionMode: mode });
        // Who changed which thread's default tool permissions, and from what: kept in the request log for a later investigation.
        context.log.event("chat.thread_permission_mode_changed", { from: thread.permissionMode ?? "auto", threadId: thread._id, to: mode });

        return null;
    });

/**
 * The mode the owner's runs on this thread use (`modeOfThread`). A comparison column whose parent still exists runs under that parent's
 * mode, whatever mode the column holds. Any other thread, a column whose parent is gone or trashed included, runs under its own
 * mode, Auto when it holds none. Owner-only; the composer shows it, so an opened comparison column does
 * not read Auto while its runs use the parent's mode.
 */
export const getEffectivePermissionMode = authQuery
    .input({ threadId: v.id("threads") })
    .output(v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"), v.null()))
    .query(async ({ args: { threadId }, ctx: context }) => {
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);

        // What the next run uses: the organization's ceiling holds it, so the composer never shows a mode that would not apply.
        return await effectiveModeOfThread(context, thread, context.user.userId, context.user.activeOrganization?.id);
    });

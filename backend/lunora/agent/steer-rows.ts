/**
 * The rows of a message the user sent into a running reply ("steering",
 * `chat/steering.ts`). Plain writes over `ctx.db`, in the caller's transaction:
 * which text, for which run and when is the caller's business.
 *
 * Where the rows go, by the parent rule of `branch-tree.ts`:
 *
 * - The steer row takes a FRESH `order` past every row of the thread (`max + 1`,
 *   `stepOrder` 0), the same place a tool-approval continuation takes
 *   (`continuationOrder`). It is inserted by `addMessagesHandler` with no prompt
 *   and no override order, so `resolveBranchParent` returns the explicit parent
 *   it is given, `pinFollowingRowParent` finds nothing after it, and the active
 *   leaf advances by the usual rule.
 * - Its explicit parent is the reply's last saved row: the tree parent of the
 *   run's pending row, which is the placeholder the previous step saved for the
 *   next one.
 * - That pending row moves to `(steer order, 1)`, just after the steer row in
 *   creation time too, and loses any explicit parent, so it follows the steer
 *   row implicitly. The run saves its later steps with
 *   the steer row as their prompt, after it (`agent/client/start.ts`).
 * - The reply's rows before the steer keep their place. No other row changes
 *   parent: a row after the pending row in storage order was pinned when the
 *   pending row went in. A row that is the pending row's child, by following it
 *   implicitly or by naming it as its parent, would be re-parented by the move
 *   (its reference would point forward), so the steer is refused instead.
 *
 * So a steered reply reads prompt → reply (its order) → steer → reply (the
 * steer's order). That is two ordinary turns in storage, and regenerate, edit
 * and fork work on either half as they would on any turn.
 */
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { TEAMMATE_STEER_GUEST_ID } from "../lib/guest-text";
import { type NotTypedMarks, userTextContent, withNotTypedMarks } from "../lib/not-typed-text";
import { patchRow } from "../lib/patch";
import { childrenOf, getThreadRow, parentOf } from "./branch-rows";
import { guestTextPart } from "../chat/lib/attached-text";
import { maskRowsOnThisShard } from "../chat/sensitive-terms-store";
import { addMessagesHandler } from "./messages";

export interface SteerRowArgs {
    /** A steer delivered into a reply that already holds a teammate's: saved marked as guest text (`chat/lib/run-latch.ts`). */
    latched?: boolean;
    /** Text the owner did not type (`lib/not-typed-text.ts`): the row is saved marked. */
    notTyped?: NotTypedMarks;
    /** The run's pending row: where its next step will be saved. */
    pendingMessageId: string;
    /**
     * `text` is a teammate's, masked with their terms when they proposed it (`chat/teammate-steering.ts`): it is not
     * masked again (their terms are on their shard), and the row is guest text under their id.
     */
    teammate?: boolean;
    text: string;
    threadId: Id<"threads">;
    /** Who sent the message: the run's user, or the teammate. */
    userId: string;
}

/**
 * Inserts the steer row and moves the pending row under it. `null`, writing
 * nothing, when the run has no next step to steer (its pending row is gone or
 * settled) or when the move would re-parent another row.
 */
export const insertSteerRow = async (ctx: MutationCtx, args: SteerRowArgs): Promise<{ messageId: string } | null> => {
    const { threadId } = args;
    const pending = await getThreadRow(ctx, threadId, args.pendingMessageId);

    if (pending?.status !== "pending") {
        return null;
    }

    // Any row that is the pending row's child now (it names it as its parent, or
    // follows it implicitly) would change parent once the pending row moves away.
    const children = await childrenOf(ctx, threadId, pending);

    if (children.length > 0) {
        return null;
    }

    const parent = await parentOf(ctx, threadId, pending);

    if (!parent) {
        return null;
    }

    const guest = [withNotTypedMarks(guestTextPart(args.text, TEAMMATE_STEER_GUEST_ID), args.notTyped ?? {})];
    let masked: { maskOwner?: string; rows: { message: { content: ReturnType<typeof userTextContent> | typeof guest; role: "user" } }[] } | null;

    if (args.teammate === true) {
        masked = {
            // A placeholder or an escaped marker in the text is read through its author's terms.
            ...(args.text.includes("\u{27E6}") && { maskOwner: args.userId }),
            rows: [{ message: { content: guest, role: "user" as const } }],
        };
    } else {
        // The steer is the run's user's own text, which another member of a shared thread reads: stored masked with their terms. Terms on
        // another shard cannot be read here, so the steer stays queued (as for any refusal above) and goes out as an ordinary message.
        const thread = await ctx.db.get("threads", threadId);
        const content = args.latched === true ? guest : userTextContent(args.text, args.notTyped ?? {});

        masked = thread ? await maskRowsOnThisShard(ctx, thread, args.userId, [{ message: { content, role: "user" as const } }]) : null;
    }

    if (!masked) {
        return null;
    }

    const { messages } = await addMessagesHandler(ctx, {
        fromUser: true,
        ...(masked.maskOwner !== undefined && { maskOwner: masked.maskOwner }),
        messages: masked.rows,
        parentMessageId: parent._id,
        threadId,
        userId: args.userId,
    });

    const [steerRow] = messages;

    if (!steerRow) {
        return null;
    }

    await patchRow(ctx.db, "messages", pending, {
        // Readers that order by creation time (the extension) must see the continuation after the steer, as storage does.
        createdAt: (steerRow.createdAt ?? steerRow._creationTime) + 1,
        order: steerRow.order,
        stepOrder: steerRow.stepOrder + 1,
        ...(pending.parentMessageId !== undefined && { parentMessageId: undefined }),
    });

    return { messageId: steerRow._id };
};

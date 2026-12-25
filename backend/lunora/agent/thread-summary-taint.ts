/**
 * What a thread's context summaries carry into a device call. It is merged twice (`devices/internal.ts`): as a snapshot when the
 * run's tool set is built (`getDeviceToolContext`) and again in `createDeviceCall`, which unions the two. The queries that load
 * the summary into the prompt run after the snapshot, so only the later re-read can cover a summary committed in between.
 *
 * The model reads a summary as notes in its system prompt, so it was shaped by every row the summary folded in,
 * tool output and attachments included. The call's own `taintedBy` (`devices/lib/taint.ts`) only sees the
 * messages left in the window, so without this a call made after the web page scrolled out of it would not ask.
 *
 * It takes the union over ALL the thread's summaries, not only the one the run reads: which one that is depends
 * on the prompt's path, and over-asking is the safe direction.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { computeTaint, type DeviceTaintSource, mergeTaint } from "../devices/lib/taint";
import { TAINT_VERSION } from "../devices/lib/taint-version";
import { agentSwitchOf } from "./agent-switch-logic";
import type { ByteMeter } from "./branch-rows";
import { walkPath } from "./branch-rows";
import { SUMMARIES_KEPT_PER_THREAD } from "./thread-summary-logic";

const summaryRowsOf = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">) =>
    await ctx.db
        .query("threadContextSummaries")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .take(SUMMARIES_KEPT_PER_THREAD + 2);

const PATH_TAINT_PAGE = 100;

/** What one call may read of message rows to tell their taint: 3,000, as far as a search for an earlier divider goes (`handoff-source.ts`), and a part of what one transaction may read. */
interface TaintReads {
    meter: ByteMeter;
    rows: number;
}

const taintReads = (): TaintReads => {
    return { meter: { limit: 4 * 1024 * 1024, used: 0 }, rows: 3000 };
};

/**
 * A file attached to a row is untrusted whatever the row's own parts look like: a document's text reaches the model as
 * text, and the file is named only by `fileIds`. Only the assistant's own rows (generated media) are left out.
 */
export const attachmentTaint = (rows: ReadonlyArray<Pick<Doc<"messages">, "fileIds" | "message">>): DeviceTaintSource[] =>
    rows.some((row) => (row.fileIds?.length ?? 0) > 0 && (row.message as { role?: unknown } | undefined)?.role !== "assistant") ? ["files"] : [];

/** What the rows of a path up to `leaf` hold. A path longer than `reads` allows counts as having read a page: the rows nobody looked at cannot be vouched for. */
const pathRowsTaint = async (
    ctx: Pick<QueryCtx, "db">,
    threadId: Id<"threads">,
    leaf: Doc<"messages">,
    reads: TaintReads = taintReads(),
): Promise<DeviceTaintSource[]> => {
    const read: DeviceTaintSource[][] = [];
    let cursor: Doc<"messages"> | null = leaf;

    while (cursor && reads.rows > 0 && reads.meter.used < reads.meter.limit) {
        const { next, rows } = await walkPath(ctx, threadId, cursor, { limit: Math.min(PATH_TAINT_PAGE, reads.rows), meter: reads.meter });

        read.push(computeTaint(rows.map((row) => row.message as { content?: unknown; role?: unknown })), attachmentTaint(rows));
        reads.rows -= rows.length;
        cursor = next;
    }

    return mergeTaint(...read, cursor ? ["web"] : undefined);
};

/**
 * The untrusted sources one summary was made from. A row with no usable record of them cannot be vouched for: it counts as having read a
 * page, never as clean. Neither can a record of an earlier `TAINT_VERSION` that names no page: the rows it covers are looked at again.
 */
export const summaryRowTaint = async (
    ctx: Pick<QueryCtx, "db">,
    row: Doc<"threadContextSummaries">,
    reads: TaintReads = taintReads(),
): Promise<DeviceTaintSource[]> => {
    if (!Array.isArray(row.taintedBy)) {
        return ["web"];
    }

    if (row.taintVersion === TAINT_VERSION || row.taintedBy.includes("web")) {
        return row.taintedBy;
    }

    const covered = await ctx.db.get("messages", row.coveredUpToMessageId);

    return mergeTaint(row.taintedBy, covered === null ? ["web"] : await pathRowsTaint(ctx, row.threadId, covered, reads));
};

/** The summaries the model may be shown in this thread. */
const shownSummariesOf = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">) => {
    const rows = await summaryRowsOf(ctx, threadId);

    // A side chat copies its parent's history but not the parent's summaries, which the model was also shown. The parent's
    // taint therefore applies to the side chat too.
    const [link] = await ctx.db
        .query("threadRelationships")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .take(1);
    const parentRows = link?.branchType === "side" ? await summaryRowsOf(ctx, link.parentThreadId as Id<"threads">) : [];

    return [...rows, ...parentRows];
};

export const threadSummaryTaint = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<DeviceTaintSource[]> => {
    // One allowance for all of them, one after the other: this runs on every device call.
    const reads = taintReads();
    const found: DeviceTaintSource[][] = [];
    const summaries = await shownSummariesOf(ctx, threadId);

    for (const row of summaries) {
        found.push(await summaryRowTaint(ctx, row, reads));
    }

    return mergeTaint(...found);
};

/**
 * What a thread carries beside its messages into a call for a machine nobody sits at (`computeUnattendedTaint`): notes in the system
 * prompt written from rows that are no longer read, whose marks of who wrote them the notes do not keep, or a handoff.
 */
export const threadUnattendedTaint = async (ctx: Pick<QueryCtx, "db">, thread: Pick<Doc<"threads">, "_id" | "hasHandoff">): Promise<DeviceTaintSource[]> => {
    const summaries = await shownSummariesOf(ctx, thread._id);

    return summaries.length > 0 || thread.hasHandoff === true ? ["files"] : [];
};

/**
 * What a handoff taken over from a coding agent carries into a device call. Such a thread (harness switch S3) starts with a
 * `portable` divider holding the agent's output (or nothing, when it said nothing in words), written by an agent that ran commands and read files and pages on the
 * user's computer. None of those tool results exist in this thread, so `computeTaint` cannot see them: the thread is
 * treated as having read a page and a device, for as long as it lasts.
 */
export const HOST_HANDOFF_TAINT: DeviceTaintSource[] = ["web", "device"];

export const threadHandoffTaint = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<DeviceTaintSource[]> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

    if (!thread?.hasHandoff) {
        return [];
    }

    // The divider that makes a thread a takeover is its first row.
    const first = await ctx.db.messages.findFirst({ orderBy: [{ order: "asc" }, { stepOrder: "asc" }], where: { threadId } });
    const part = first && agentSwitchOf(first);

    return part?.from.kind === "host" ? HOST_HANDOFF_TAINT : [];
};

/**
 * What an agent that takes over from a thread has read when it is handed that thread's turns: the tool results and
 * attachments on its active path up to `leaf` (the handoff keeps only the text, but that text was written from them),
 * the summaries that folded older rows, and a takeover the thread itself was.
 */
export const threadPathTaint = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, leaf: Doc<"messages">): Promise<DeviceTaintSource[]> =>
    mergeTaint(await pathRowsTaint(ctx, threadId, leaf), await threadSummaryTaint(ctx, threadId), await threadHandoffTaint(ctx, threadId));

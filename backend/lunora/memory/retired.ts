/**
 * Retired memories: rows that stopped being current (revised, merged, compressed, expired, decayed, contradicted, a
 * duplicate of an older row, or replaced when the person brought back an earlier version) but were kept as history. Memory settings lists them with
 * the reason and lets the person bring one back. A deleted memory is gone (`deleteMemoryRows`) and never listed here.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { isExpired } from "./dates";
import { reembedRewordedMemory, requireOwnMemory, supersedeMemory, userTimeZone } from "./functions";
import { logRedaction, redactMemoryText } from "./redact";
import { hiddenRetiredRow } from "./retired-row";
import { DECAY_STEP, localDayOf, type ReflectionOp, RETIRE_BELOW_CONFIDENCE } from "./reflection-logic";

export type MemoryRetiredReason = NonNullable<Doc<"memories">["retiredReason"]>;

/** Why reflection retired a row, read from the op's shape (`reflection-logic.ts`). */
export const reflectionRetiredReason = (op: Extract<ReflectionOp, { kind: "supersede" }>): MemoryRetiredReason => {
    if (op.byMemoryId === op.memoryId) {
        return op.expiredOn === undefined ? "decayed" : "expired";
    }

    if (op.duplicate === true) {
        return "duplicate";
    }

    return op.merge === true ? "merged" : "contradicted";
};

/** Reasons that mean another version of the same fact took the row's place: bringing it back swaps the two. */
const SWAP_REASONS: ReadonlySet<MemoryRetiredReason> = new Set(["brought_back_over", "contradicted", "revised"]);

/** Links of a `supersededBy` chain one row's lookup follows to the version current now. */
const SUCCESSOR_HOPS = 20;

/** Links one page of the retired list follows in all; a row past it shows no current version. */
export const PAGE_SUCCESSOR_HOPS = 200;

/**
 * Reasons a row retired into a version can carry that mean the version may hold that row's fact: a merge or promotion
 * into it, a compression, and a reason not recorded (`null`). The rest (`revised`, `contradicted`, `duplicate`,
 * `brought_back_over`) are versions of the same fact. A decay or an expiry points a row at itself, never at another.
 */
const ABSORBING_REASONS = ["merged", "compressed", "decayed", "expired", null] as const;

/**
 * The version of a retired row's fact that is current now, and whether every link on the way to it was another version
 * of the same fact ({@link SWAP_REASONS}): a merge, promotion, compression or duplicate on the way means the current row
 * holds other facts too.
 */
export interface SuccessorPath {
    current: Doc<"memories"> | null;
    /** The page's link budget ran out before the walk ended: whether there is a current version is not known. */
    cut?: true;
    /** The current version absorbed another row ({@link ABSORBING_REASONS}): it holds a fact beyond this one, so it is not swapped away. */
    holdsOtherFacts?: true;
    /**
     * Links from the row to the current version, kept with a cached result so a row that reaches it through another
     * row's walk counts the whole chain against {@link SUCCESSOR_HOPS}, as its own walk would.
     */
    links: number;
    sameFact: boolean;
}

/** Reads shared by the lookups of one page: each row's result, kept by id, each current version's absorption, and the links left to follow. */
export interface SuccessorCache {
    absorbed: Map<string, boolean>;
    hopsLeft: number;
    resolved: Map<string, SuccessorPath>;
}

export const successorCache = (hops = PAGE_SUCCESSOR_HOPS): SuccessorCache => {
    return { absorbed: new Map(), hopsLeft: hops, resolved: new Map() };
};

/**
 * Whether the version `id` absorbed a row of another fact: one `.first()` per {@link ABSORBING_REASONS} reason on
 * `by_userId_supersededBy_retiredReason`, stopping at the first hit. Each reads at most one row and is charged to the
 * page's budget, so a check never reads more than five rows however much history points at the version.
 */
const holdsOtherFacts = async (ctx: Pick<QueryCtx, "db">, id: Id<"memories">, userId: string, cache: SuccessorCache): Promise<boolean | "unknown"> => {
    const known = cache.absorbed.get(id as string);

    if (known !== undefined) {
        return known;
    }

    let absorbed = false;

    for (const reason of ABSORBING_REASONS) {
        // Each read is charged to the page's budget, as a link is; past it, whether the version absorbed a fact is not known.
        if (cache.hopsLeft <= 0) {
            return "unknown";
        }

        cache.hopsLeft -= 1;

        const hit = await ctx.db
            .query("memories")
            .withIndex("by_userId_supersededBy_retiredReason", (q) => q.eq("userId", userId).eq("supersededBy", id).eq("retiredReason", reason))
            .first();

        if (hit) {
            absorbed = true;
            break;
        }
    }

    cache.absorbed.set(id as string, absorbed);

    return absorbed;
};

const NO_SUCCESSOR: SuccessorPath = { current: null, links: 0, sameFact: false };

/**
 * Follows `row`'s `supersededBy` past rows retired since (A → B → C gives C), at most {@link SUCCESSOR_HOPS} links and
 * within the cache's budget. No current version when the chain ends at a row retired by itself, leaves the caller's
 * rows, loops, runs out of links, or reaches a deleted row. Every row walked keeps its result in the cache, so rows of
 * one page that share a chain read it once.
 */
export const currentSuccessor = async (
    ctx: Pick<QueryCtx, "db">,
    row: Doc<"memories">,
    userId: string,
    // One row's own walk: its links and one absorption read per version.
    cache: SuccessorCache = successorCache(SUCCESSOR_HOPS * 2 + 1),
): Promise<SuccessorPath> => {
    const own = cache.resolved.get(row._id as string);

    if (own) {
        return own;
    }

    const walked: Doc<"memories">[] = [];
    const visited = new Set<string>([row._id as string]);
    let link = row;
    let found: SuccessorPath = NO_SUCCESSOR;
    let cut = false;
    let capped = false;
    // The current version was written after the link into it: an import, an extraction UPDATE, reflection or an edit
    // rewrote it in place and it may hold a fact the brought-back row lacks. Unknown times count as written.
    let changedInPlace = false;
    // The retired row a cached result was found for, when the walk ended there.
    let reachedCached: Id<"memories"> | undefined;

    for (;;) {
        walked.push(link);

        const next = link.supersededBy;
        // A link another row of the page already followed: its result is reused, not read again.
        const known = next ? cache.resolved.get(next as string) : undefined;

        if (known) {
            found = known;
            reachedCached = next;
            break;
        }

        if (!next || visited.has(next as string)) {
            break;
        }

        // Past the limit for this row, not for every row walked: a nearer one (A1 of A0 → … → A21) may still reach
        // the end within its own 20, so nothing of this walk is cached.
        if (walked.length > SUCCESSOR_HOPS) {
            capped = true;
            break;
        }

        // Not kept in the cache: another row, or the bring-back's own walk, may still reach the end.
        if (cache.hopsLeft <= 0) {
            cut = true;
            break;
        }

        visited.add(next as string);
        cache.hopsLeft -= 1;

        const read = await ctx.db.get("memories", next);

        if (read?.userId !== userId) {
            break;
        }

        if (!read.supersededBy) {
            found = { current: read, links: 0, sameFact: true };
            changedInPlace = read.updatedAt === undefined || link.retiredAt === undefined || read.updatedAt > link.retiredAt;
            break;
        }

        link = read;
    }

    if (cut) {
        return { current: null, cut: true, links: 0, sameFact: false };
    }

    if (capped) {
        return NO_SUCCESSOR;
    }

    // Whether the current version holds a fact beyond this one: changed in place after the link into it, or absorbed
    // another row. Only the row one link from it can swap (`replacesSuccessor`), so only that row's result needs it.
    // Read before anything is cached: a budget that runs out here leaves the whole walk unknown.
    let currentHoldsOtherFacts = false;

    if (found.current && reachedCached === undefined) {
        const absorbed = changedInPlace || (await holdsOtherFacts(ctx, found.current._id, userId, cache));

        if (absorbed === "unknown") {
            return { current: null, cut: true, links: 0, sameFact: false };
        }

        currentHoldsOtherFacts = absorbed;
    }

    const nearestFirst = walked.toReversed();

    // Each row walked adds its own link to the result. A row farther than SUCCESSOR_HOPS links has no current version,
    // however its chain was read.
    for (const [index, walkedRow] of nearestFirst.entries()) {
        const reason = walkedRow.retiredReason;
        const links = found.links + 1;

        found =
            found.current !== null && links > SUCCESSOR_HOPS
                ? { ...NO_SUCCESSOR, links }
                : {
                      ...found,
                      ...(index === 0 && currentHoldsOtherFacts && { holdsOtherFacts: true as const }),
                      links,
                      sameFact: found.sameFact && reason !== undefined && SWAP_REASONS.has(reason),
                  };
        cache.resolved.set(walkedRow._id as string, found);
    }

    return found;
};

/**
 * Whether bringing `row` back retires the current version of its fact in its place: only when the row links straight to
 * it and that link is another version of the same fact (a revision, a contradiction, or the person bringing the other
 * version back earlier), so the person keeps the one version they chose. The current version must be their own active,
 * unpinned row in the same scope, unchanged since the link, and must not have absorbed another row's fact
 * (`holdsOtherFacts`: A revised to C, then D merged into C, keeps C). Any other case keeps both active.
 */
export const replacesSuccessor = (row: Doc<"memories">, path: SuccessorPath, userId: string): path is SuccessorPath & { current: Doc<"memories"> } =>
    // One link only: a version mid-chain may have taken a fact in place (an import, an extraction UPDATE) and handed it
    // on, and its own record of that was overwritten when it was retired. A longer chain keeps both versions active.
    path.links === 1 &&
    path.sameFact &&
    path.holdsOtherFacts !== true &&
    path.current !== null &&
    path.current._id !== row._id &&
    path.current.userId === userId &&
    !path.current.supersededBy &&
    path.current.pinned !== true &&
    (path.current.botId ?? undefined) === (row.botId ?? undefined);

/** What the list says bringing `row` back does to the current version of its fact. */
const replacesCurrentOf = (row: Doc<"memories">, text: string | null, path: SuccessorPath, userId: string): boolean | "unknown" => {
    if (text === null) {
        return false;
    }

    return path.cut ? "unknown" : replacesSuccessor(row, path, userId);
};

/**
 * The rows among `rows` whose `supersededBy` names a memory that no longer exists: older versions of a deleted memory
 * that the delete has not reached yet (it takes 100 per write and a follow-up job the rest, `eraseOlderVersions`). They
 * are not listed and not brought back, or a bring-back would clear the link the follow-up matches them by and keep them
 * after the person deleted their memory. A row retired by itself (a decay, an expiry) points at itself and stays.
 */
const deletedSuccessors = async (ctx: Pick<QueryCtx, "db">, rows: ReadonlyArray<Doc<"memories">>): Promise<Set<string>> => {
    const pointed = [...new Set(rows.flatMap((row) => (row.supersededBy && row.supersededBy !== row._id ? [row.supersededBy] : [])))];
    const found = await Promise.all(pointed.map(async (id) => [id as string, await ctx.db.get("memories", id)] as const));
    const missing = new Set(found.flatMap(([id, row]) => (row === null ? [id] : [])));

    return new Set(rows.flatMap((row) => (row.supersededBy && missing.has(row.supersededBy as string) ? [row._id as string] : [])));
};

/** Rows one page of the retired list holds by default, and at most. */
const RETIRED_PAGE = 25;
const RETIRED_PAGE_MAX = 50;
/** Reads one page of the list makes at most, when rows it keeps back fill the first ones. */
const RETIRED_READS_PER_PAGE = 4;

/**
 * A brought-back row's confidence floor: one decay step above the retirement line, so the next reflection does not
 * retire a decayed row again the night it came back.
 */
export const BROUGHT_BACK_CONFIDENCE = RETIRE_BELOW_CONFIDENCE + DECAY_STEP;

/**
 * The caller's retired memories, newest retirement first, a page at a time. Each carries why it was retired (absent for
 * a row retired before reasons were kept) and, when another of the caller's rows replaced it, that row's text. No
 * evidence quotes: those stay behind `getMemorySource` and its lock checks.
 */
export const listRetiredMemories = authQuery
    // Paged by "Show more" with a cursor alone: no end cursor or row cap is taken, so none can be ignored.
    .input({ paginationOpts: v.optional(v.object({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), numItems: v.number() })) })
    .output(
        v.object({
            // `null` once the last page was read.
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    _id: v.string(),
                    botName: v.optional(v.string()),
                    // False for a row whose text is only a secret: it can't come back, and its text is not sent.
                    canBringBack: v.boolean(),
                    fromBot: v.boolean(),
                    memory: v.string(),
                    // Bringing it back retires the current version it lost to (`replacesSuccessor`); `unknown` when the page's
                    // link budget ran out before its chain ended (the bring-back walks it again on its own).
                    replacesCurrent: v.union(v.boolean(), v.literal("unknown")),
                    retiredAt: v.number(),
                    retiredReason: v.optional(
                        v.union(
                            v.literal("revised"),
                            v.literal("merged"),
                            v.literal("compressed"),
                            v.literal("expired"),
                            v.literal("decayed"),
                            v.literal("contradicted"),
                            v.literal("brought_back_over"),
                            v.literal("duplicate"),
                        ),
                    ),
                    successor: v.optional(v.string()),
                    type: v.union(v.literal("identity"), v.literal("preference"), v.literal("context"), v.literal("activity"), v.literal("experience")),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const options = args.paginationOpts ?? { cursor: null, numItems: RETIRED_PAGE };
        const numberItems = Math.min(Math.max(1, options.numItems), RETIRED_PAGE_MAX);
        const rows: Doc<"memories">[] = [];
        let { cursor } = options;
        let isDone = false;

        // Rows the list keeps back (`hiddenRetiredRow`) can fill a read; it reads on, within RETIRED_READS_PER_PAGE, until
        // the page has rows to show or the list ends, so a page is never empty while listable rows follow.
        for (let read = 0; read < RETIRED_READS_PER_PAGE && rows.length < numberItems && !isDone; read += 1) {
            const result = await ctx.db
                .query("memories")
                .withIndex("by_userId_retiredAt", (q) => q.eq("userId", userId).gt("retiredAt", 0))
                .order("desc")
                // Only the rows still missing: a read of k rows shows at most k, so the page never passes `numberItems` and the
                // cursor stays exactly where the next page starts.
                .paginate({ cursor, numItems: numberItems - rows.length });

            const candidates = result.page.filter((row) => row.supersededBy !== undefined && row.retiredAt !== undefined && !hiddenRetiredRow(row));
            const gone = await deletedSuccessors(ctx, candidates);

            rows.push(...candidates.filter((row) => !gone.has(row._id as string)));
            cursor = result.continueCursor;
            isDone = result.isDone;
        }

        // Each row's current version, the chain followed past rows retired since, with reads shared across the page
        // and bounded by its link budget.
        const cache = successorCache();
        const successors = new Map<string, SuccessorPath>();

        for (const row of rows) {
            successors.set(row._id as string, await currentSuccessor(ctx, row, userId, cache));
        }

        // One read per distinct bot on the page; only the caller's own are named.
        const botIds = [...new Set(rows.flatMap((row) => (row.botId ? [row.botId] : [])))];
        const bots = await Promise.all(botIds.map(async (id) => ctx.db.get("bots", id)));
        const botNames = new Map(bots.flatMap((bot) => (bot?.userId === userId ? [[bot._id as string, bot.name] as const] : [])));

        return {
            continueCursor: cursor,
            isDone,
            page: rows.map((row) => {
                const path = successors.get(row._id as string) ?? NO_SUCCESSOR;
                const text = redactMemoryText(row.memory);

                return {
                    _id: row._id as string,
                    botName: row.botId ? botNames.get(row.botId as string) : undefined,
                    canBringBack: text !== null,
                    fromBot: row.botId !== undefined,
                    memory: text ?? "",
                    replacesCurrent: replacesCurrentOf(row, text, path, userId),
                    retiredAt: row.retiredAt ?? 0,
                    retiredReason: row.retiredReason ?? undefined,
                    // Redacted as the row's own text is: a row stored before redaction may hold a secret.
                    successor: path.current ? (redactMemoryText(path.current.memory) ?? undefined) : undefined,
                    type: row.type,
                };
            }),
        };
    });

/**
 * Makes one of the caller's retired memories current again, and keeps it so. The row is active from this write on,
 * confirmed now, stamped `restoredAt` (reflection and compression leave it alone for `RESTORED_PROTECTION_MS`), and
 * re-embedded on the owner's shard (its vector went when it was retired). A row past its end date loses that end date:
 * bringing it back is the person's newest statement that it holds.
 * A row that lost to another version of the same fact swaps back: that version, current now, is retired in the same
 * write (`brought_back_over`, `replacesSuccessor`). Whatever else replaced a row (a merge, a compression anywhere on the
 * chain) stays active: it holds other facts too. Works with memory off, as edit and delete do: it is the person's own data.
 */
export const bringBackMemory = authMutation
    .use(rateLimit("memory/update"))
    .input({ memoryId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const row = await requireOwnMemory(ctx, args.memoryId, userId);

        if (!row.supersededBy) {
            throw new LunoraError("BAD_REQUEST", "This memory is not retired");
        }

        const successorGone = await deletedSuccessors(ctx, [row]);

        if (hiddenRetiredRow(row) || successorGone.has(row._id as string)) {
            throw new LunoraError("BAD_REQUEST", "This memory can't be brought back");
        }

        // The backstop every write runs: a row stored before redaction may hold a secret it must not carry back.
        const text = redactMemoryText(row.memory);

        if (text === null) {
            throw new LunoraError("BAD_REQUEST", "A memory can't hold only a password, key or token");
        }

        const { now } = ctx;
        const expired = isExpired(row, localDayOf(now, await userTimeZone(ctx, userId)));
        const path = await currentSuccessor(ctx, row, userId);
        const swap = replacesSuccessor(row, path, userId);

        await patchRow(ctx.db, "memories", row, {
            lastConfirmedAt: now,
            restoredAt: now,
            retiredAt: undefined,
            retiredReason: undefined,
            supersededBy: undefined,
            updatedAt: now,
            ...(text !== row.memory && { memory: text }),
            ...(row.confidence !== undefined && row.confidence < BROUGHT_BACK_CONFIDENCE && { confidence: BROUGHT_BACK_CONFIDENCE }),
            ...(expired && { validUntil: undefined }),
        });

        if (swap) {
            await supersedeMemory(ctx, path.current._id, row._id, now, "brought_back_over");
        }

        await reembedRewordedMemory(ctx, row._id, userId);

        logRedaction(ctx.log, "edit", { dropped: 0, redacted: text === row.memory ? 0 : 1 });
        ctx.log.event("memory.bring_back", { expired, reason: row.retiredReason ?? "unknown", replaced: swap });

        return null;
    });

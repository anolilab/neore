/**
 * The browser module's erasure and export. Erasure is for account deletion (called by `gdpr/steps/deletion-steps.ts`) and for a
 * deleted thread's ask rows (called by `agent/threads.ts`), plain functions over the caller's `ctx`. The export is read a page per
 * workflow step by `gdpr/workflows/export-workflow.ts` and stored as an object (`storeBrowserExportPage`), which the export file's
 * action reads back (`export-pages.ts`).
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/internal";
import { internalAction, internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, deleteParentsWithinBudget, full } from "../gdpr/batch";
import { withDependency } from "../lib/dependency";
import { gdprLogger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { browserExportUserPrefix, browserPageFileBytes } from "./export-pages";

/**
 * Deletes one batch of the sites a deleted thread's runs asked the person to clear; `true` when none are left. The
 * thread delete (`agent/threads.ts`) runs it page by page until then.
 */
export const deleteHumanChecksOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const rows = await ctx.db
        .query("browserHumanChecks")
        .withIndex("by_threadId_site_run", (q) => q.eq("threadId", threadId))
        .take(BATCH + 1);
    const batch = rows.slice(0, BATCH);

    await Promise.all(batch.map((row) => ctx.db.delete("browserHumanChecks", row._id)));

    return rows.length <= BATCH;
};

/**
 * Deletes one batch of a deleted thread's browser sessions with their actions: the address each page was on and what the agent did there. `true` when
 * none are left; `false` means the page runs again. The cloud browser itself closes on the renderer's idle reap, which no row here holds.
 */
export const deleteBrowserSessionsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const sessions = await ctx.db
        .query("browserSessions")
        .withIndex("by_threadId_status", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    const more = await deleteParentsWithinBudget(
        sessions,
        async (session, limit) =>
            await ctx.db
                .query("browserActions")
                .withIndex("by_sessionId_timestamp", (q) => q.eq("sessionId", session._id))
                .take(limit),
        {
            child: (action) => ctx.db.delete("browserActions", action._id),
            parent: (session) => ctx.db.delete("browserSessions", session._id),
        },
        BATCH,
    );

    return !more;
};

/**
 * A deleted person's browsers in somebody else's chats, on that owner's shard (`agent/deleted-authors.ts`): one still open is the chat's, so it
 * becomes the owner's; an ended one goes with its log, and so do the asks to clear a site.
 */
export const handOverBrowserSessions = async (ctx: MutationCtx, userId: string, ownerId: string): Promise<BatchResult> => {
    const sessions = await ctx.db
        .query("browserSessions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();

    for (const session of sessions) {
        if (session.status === "active") {
            await ctx.db.patch("browserSessions", session._id, { userId: ownerId });
        }
    }

    // What is left is ended.
    return await eraseBrowserDataForUser(ctx, userId);
};

/**
 * Browser sessions with their actions, the sites a run asked the user to clear, and the user's browser extensions.
 * The ask rows grow with use, so they go first, one {@link BATCH} per call (`hasMore` while any may remain); the
 * sessions and extensions go in the call that finds none left.
 */
export const eraseBrowserDataForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const humanChecks = await ctx.db
        .query("browserHumanChecks")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    if (humanChecks.length > 0) {
        await Promise.all(humanChecks.map((check) => ctx.db.delete("browserHumanChecks", check._id)));

        if (full(humanChecks)) {
            return { hasMore: true };
        }
    }

    // Delete browser sessions and their actions
    const sessions = await ctx.db
        .query("browserSessions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();

    const allActions = await Promise.all(
        sessions.map((session) =>
            ctx.db
                .query("browserActions")
                .withIndex("by_sessionId_timestamp", (q) => q.eq("sessionId", session._id))
                .collect(),
        ),
    );

    // Delete browser extensions
    const extensions = await ctx.db
        .query("browserExtensions")
        .withIndex("by_userId_status", (q) => q.eq("userId", userId))
        .collect();

    await Promise.all([
        ...allActions.flat().map((a) => ctx.db.delete("browserActions", a._id)),
        ...sessions.map((s) => ctx.db.delete("browserSessions", s._id)),
        ...extensions.map((entry) => ctx.db.delete("browserExtensions", entry._id)),
    ]);

    return { hasMore: false };
};

/**
 * What one export page may cost. `PAGE_BYTES`: the JSON the page holds; it ends once that is spent, so it holds at most one read
 * ({@link BATCH} rows at {@link EXPORT_ROW_BYTES}) more, {@link PAGE_MAX_BYTES}. `READ_BYTES`: what its reads may cost, half of Lunora's
 * 32 MiB per transaction (`DEFAULT_TRANSACTION_LIMITS.maxReadBytes`), charged the whole row, a typed `value` included. `QUERIES`: the
 * reads it makes, so a walk over many empty sessions ends its page too.
 */
const PAGE_BYTES = 512 * 1024;
const READ_BYTES = 16 * 1024 * 1024;
const QUERIES = 100;

/**
 * What a read reckons each row it has not seen costs: the largest the page has read, never under `ROW_FLOOR_BYTES`, so small rows
 * are read a {@link BATCH} at a time and the other 16 MiB of the transaction covers rows a little larger than any seen. A page whose
 * read passes the transaction's limit all the same is read again `cautious`, at `STORED_ROW_BYTES` a row (the shard's SQLite caps a
 * row at 2 MB), which no read can pass.
 */
const ROW_FLOOR_BYTES = 64 * 1024;
const STORED_ROW_BYTES = 2 * 1024 * 1024;

/** The JSON of one exported string, or of a list of them; longer ones are cut and named in the row's `truncated`. */
export const EXPORT_FIELD_BYTES = 4096;

/** The most one exported row's JSON can be: every field at {@link EXPORT_FIELD_BYTES}, its names and `truncated` besides. */
export const EXPORT_ROW_BYTES = 48 * 1024;

/** The most a stored page can be: {@link PAGE_BYTES}, and the read that passed it. */
const PAGE_MAX_BYTES = PAGE_BYTES + BATCH * EXPORT_ROW_BYTES;

const ENCODER = new TextEncoder();
const jsonBytes = (value: unknown): number => ENCODER.encode(JSON.stringify(value)).length;

const LONE_HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;

/** The first `length` UTF-16 units of `text`, one fewer when the last would split a surrogate pair. */
const prefixOf = (text: string, length: number): string => {
    const prefix = text.slice(0, length);

    return LONE_HIGH_SURROGATE.test(prefix) ? prefix.slice(0, -1) : prefix;
};

/**
 * The longest prefix of `text` whose JSON fits `maxBytes`, never inside a surrogate pair. A prefix's JSON only grows with its length,
 * so a binary search over the length finds it; each unit is at least one JSON byte and the quotes take two, so no longer prefix fits.
 */
const cutText = (text: string, maxBytes = EXPORT_FIELD_BYTES): string => {
    let low = 0;
    let high = Math.min(text.length, Math.max(0, maxBytes - 2));

    while (low < high) {
        const middle = Math.ceil((low + high) / 2);

        if (jsonBytes(prefixOf(text, middle)) <= maxBytes) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }

    return prefixOf(text, low);
};

/** The most items a list keeps: each needs its quotes and a comma, an empty string at the least. */
const LIST_ITEMS = Math.floor((EXPORT_FIELD_BYTES - 1) / 3);

/**
 * `items` whose JSON fits {@link EXPORT_FIELD_BYTES}, each item kept: the short ones whole, the long ones cut to an equal share of
 * what the short ones leave. `cut` lists the indices cut, and `"<n>-"` when the items from `n` on are left out (past {@link LIST_ITEMS}).
 */
const cutList = (items: string[]): { cut: string[]; kept: string[] } => {
    const listed = items.slice(0, LIST_ITEMS);
    // The JSON strings' bytes, without the brackets and commas.
    let left = EXPORT_FIELD_BYTES - 2 - Math.max(0, listed.length - 1);
    let share = left;
    let unsized = listed.length;

    const sizes = listed.map((item) => jsonBytes(item)).toSorted((a, b) => a - b);

    for (const size of sizes) {
        share = Math.floor(left / unsized);

        if (size > share) {
            break;
        }

        left -= size;
        unsized -= 1;
    }

    const cut: string[] = [];
    const kept = listed.map((item, index) => {
        if (jsonBytes(item) <= share) {
            return item;
        }

        cut.push(String(index));

        return cutText(item, share);
    });

    return { cut: listed.length < items.length ? [...cut, `${String(listed.length)}-`] : cut, kept };
};

/**
 * `row` with each string, and each list of strings, cut to {@link EXPORT_FIELD_BYTES}; `truncated` names the fields cut, a list's
 * with the items it cut (`capabilities[0,3]`), so the export says where it holds less than was stored.
 */
const capped = <R extends Record<string, unknown>>(row: R): R & { truncated?: string[] } => {
    const out: Record<string, unknown> = { ...row };
    const truncated: string[] = [];

    for (const [key, value] of Object.entries(row)) {
        if (typeof value === "string" && jsonBytes(value) > EXPORT_FIELD_BYTES) {
            out[key] = cutText(value);
            truncated.push(key);
        } else if (Array.isArray(value) && jsonBytes(value) > EXPORT_FIELD_BYTES) {
            const { cut, kept } = cutList(value as string[]);

            out[key] = kept;
            truncated.push(`${key}[${cut.join(",")}]`);
        }
    }

    return (truncated.length > 0 ? { ...out, truncated } : out) as R & { truncated?: string[] };
};

/** What the page has spent so far. */
interface Spent {
    bytes: number;
    queries: number;
    readBytes: number;
    /** What a row not yet read is reckoned to cost ({@link ROW_FLOOR_BYTES}). */
    rowBytes: number;
}

const spentNothing = (cautious: boolean): Spent => {
    return { bytes: 0, queries: 0, readBytes: 0, rowBytes: cautious ? STORED_ROW_BYTES : ROW_FLOOR_BYTES };
};

/**
 * The most rows the next read may take: none once the page has spent its queries or its output, and never so many that, each
 * at what a row is reckoned to cost, they would pass the page's read budget.
 */
const nextLimit = (spent: Spent): number => {
    if (spent.queries >= QUERIES || spent.bytes >= PAGE_BYTES) {
        return 0;
    }

    return Math.max(0, Math.min(BATCH, Math.floor((READ_BYTES - spent.readBytes) / spent.rowBytes)));
};

const charge = (spent: Spent, rows: ReadonlyArray<unknown>): void => {
    spent.queries += 1;

    for (const row of rows) {
        const bytes = jsonBytes(row);

        spent.readBytes += bytes;
        spent.rowBytes = Math.max(spent.rowBytes, bytes);
    }
};

/**
 * Where the next page starts: `phase` names the table and `page` the cursor in it. For `actions`, `page` is the cursor in the user's
 * sessions after the batch being read, `sessions` that batch's sessions still to read, `inner` the cursor in the first one's actions,
 * and `last` says no batch follows.
 */
const vBrowserExportCursor = v.object({
    inner: v.optional(v.string().max(MAX_LENGTH.cursor)),
    last: v.optional(v.boolean()),
    page: v.optional(v.string().max(MAX_LENGTH.cursor)),
    phase: v.union(v.literal("sessions"), v.literal("actions"), v.literal("humanChecks"), v.literal("extensions")),
    sessions: v.optional(v.array(v.string().max(MAX_LENGTH.id))),
});

export type BrowserExportCursor = Infer<typeof vBrowserExportCursor>;

/** The fields of a row cut to fit ({@link capped}); absent when none was. */
const vTruncated = v.optional(v.array(v.string()));

/**
 * What the export keeps of a session: when it ran, how it ended, the last page it showed and the extension that drove it. Left out: the renderer's connect
 * URL and session id (credentials for a browser), the in-flight holds and the live-view `control` claim (bookkeeping, and an
 * opaque holder of the person who drove).
 */
const vExportSession = v.object({
    completedAt: v.optional(v.number()),
    currentUrl: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    extensionId: v.optional(v.string()),
    extensionVersion: v.optional(v.string()),
    id: v.string(),
    lastActivityAt: v.number(),
    source: v.optional(v.string()),
    startedAt: v.number(),
    status: v.string(),
    threadId: v.string(),
    truncated: vTruncated,
});

/** An action without its `value`: typed text can be a password the agent filled in. */
const vExportAction = v.object({
    action: v.string(),
    actor: v.optional(v.string()),
    durationMs: v.optional(v.number()),
    errorMessage: v.optional(v.string()),
    sessionId: v.string(),
    success: v.boolean(),
    target: v.optional(v.string()),
    timestamp: v.number(),
    truncated: vTruncated,
});

const vExportHumanCheck = v.object({
    askedAt: v.number(),
    inText: v.optional(v.boolean()),
    reported: v.optional(v.boolean()),
    resolution: v.optional(v.union(v.literal("declined"), v.literal("done"))),
    resolvedAt: v.optional(v.number()),
    site: v.string(),
    threadId: v.string(),
    truncated: vTruncated,
});

/** An extension without its pairing code, a credential for pairing it. */
const vExportExtension = v.object({
    browserInfo: v.optional(v.string()),
    capabilities: v.optional(v.array(v.string())),
    extensionId: v.string(),
    extensionVersion: v.optional(v.string()),
    lastSeenAt: v.optional(v.number()),
    pairedAt: v.optional(v.number()),
    status: v.string(),
    truncated: vTruncated,
});

const vBrowserExportPage = v.object({
    actions: v.array(vExportAction),
    extensions: v.array(vExportExtension),
    humanChecks: v.array(vExportHumanCheck),
    next: v.optional(vBrowserExportCursor),
    sessions: v.array(vExportSession),
});

type BrowserExportPage = Infer<typeof vBrowserExportPage>;

const EMPTY_PAGE = { actions: [], extensions: [], humanChecks: [], sessions: [] };

/** An action as the export keeps it (`vExportAction`). */
const exportedAction = (row: Doc<"browserActions">, sessionId: string): Infer<typeof vExportAction> =>
    capped({
        action: row.action,
        sessionId,
        success: row.success === 1,
        timestamp: row.timestamp,
        ...(row.actor !== undefined && { actor: row.actor }),
        ...(row.durationMs !== undefined && { durationMs: row.durationMs }),
        ...(row.errorMessage !== undefined && { errorMessage: row.errorMessage }),
        ...(row.target !== undefined && { target: row.target }),
    });

const exportedSession = (row: Doc<"browserSessions">): Infer<typeof vExportSession> =>
    capped({
        id: row._id as string,
        lastActivityAt: row.lastActivityAt,
        startedAt: row.startedAt,
        status: row.status,
        threadId: row.threadId as string,
        ...(row.completedAt !== undefined && { completedAt: row.completedAt }),
        ...(row.currentUrl !== undefined && { currentUrl: row.currentUrl }),
        ...(row.errorMessage !== undefined && { errorMessage: row.errorMessage }),
        ...(row.extensionId !== undefined && { extensionId: row.extensionId }),
        ...(row.extensionVersion !== undefined && { extensionVersion: row.extensionVersion }),
        ...(row.source !== undefined && { source: row.source }),
    });

const exportedHumanCheck = (row: Doc<"browserHumanChecks">): Infer<typeof vExportHumanCheck> =>
    capped({
        askedAt: row.askedAt,
        site: row.site,
        threadId: row.threadId as string,
        ...(row.inText !== undefined && { inText: row.inText }),
        ...(row.reported !== undefined && { reported: row.reported }),
        ...(row.resolution !== undefined && { resolution: row.resolution }),
        ...(row.resolvedAt !== undefined && { resolvedAt: row.resolvedAt }),
    });

const exportedExtension = (row: Doc<"browserExtensions">): Infer<typeof vExportExtension> =>
    capped({
        extensionId: row.extensionId,
        status: row.status,
        ...(row.browserInfo !== undefined && { browserInfo: row.browserInfo }),
        ...(row.capabilities !== undefined && { capabilities: row.capabilities }),
        ...(row.extensionVersion !== undefined && { extensionVersion: row.extensionVersion }),
        ...(row.lastSeenAt !== undefined && { lastSeenAt: row.lastSeenAt }),
        ...(row.pairedAt !== undefined && { pairedAt: row.pairedAt }),
    });

type Read<R> = { continueCursor?: string | null; isDone: boolean; page: R[] };

/**
 * Reads one table from `cursor` in reads sized by {@link nextLimit} until it ends or the page's budget is spent; `next` is
 * where the rest starts, absent when the table is done.
 */
const collectRows = async <R, E>(
    read: (cursor: string | undefined, limit: number) => Promise<Read<R>>,
    exported: (row: R) => E,
    cursor: string | undefined,
    cautious: boolean,
): Promise<{ next?: string; rows: E[] }> => {
    const spent = spentNothing(cautious);
    const rows: E[] = [];
    let at = cursor;

    for (let limit = nextLimit(spent); limit > 0; limit = nextLimit(spent)) {
        const page = await read(at, limit);

        charge(spent, page.page);

        for (const row of page.page) {
            const value = exported(row);

            spent.bytes += jsonBytes(value);
            rows.push(value);
        }

        if (page.isDone || !page.continueCursor) {
            return { rows };
        }

        at = page.continueCursor;
    }

    return { next: at, rows };
};

/**
 * Walks the user's sessions from `cursor`, a batch sized by {@link nextLimit} at a time, reading each one's actions in reads sized
 * the same way, until the page's budget is spent. It stops only before a read, so the cursor names exactly where the next page
 * starts: the batch's sessions not yet read are carried in it, so a page that ends mid-batch neither repeats nor skips one.
 */
const collectActionsPage = async (ctx: Pick<QueryCtx, "db">, userId: string, cursor: BrowserExportCursor, cautious: boolean): Promise<BrowserExportPage> => {
    const spent = spentNothing(cautious);
    const actions: Infer<typeof vExportAction>[] = [];
    let { inner: actionCursor, last = false, page: sessionCursor, sessions: pending = [] } = cursor;
    const stop = (): BrowserExportPage => {
        return {
            ...EMPTY_PAGE,
            actions,
            next: {
                phase: "actions",
                sessions: pending,
                ...(actionCursor !== undefined && { inner: actionCursor }),
                ...(last && { last }),
                ...(sessionCursor !== undefined && { page: sessionCursor }),
            },
        };
    };

    for (;;) {
        const [sessionId] = pending;

        if (sessionId === undefined) {
            if (last) {
                return { ...EMPTY_PAGE, actions };
            }

            const limit = nextLimit(spent);

            if (limit === 0) {
                return stop();
            }

            const sessions = await ctx.db.browserSessions.findMany({ cursor: sessionCursor, limit, where: { userId } });

            charge(spent, sessions.page);
            pending = sessions.page.map((session) => session._id as string);
            last = sessions.isDone || !sessions.continueCursor;
            sessionCursor = last ? undefined : (sessions.continueCursor ?? undefined);
            continue;
        }

        for (;;) {
            const limit = nextLimit(spent);

            if (limit === 0) {
                return stop();
            }

            const page = await ctx.db.browserActions.findMany({
                cursor: actionCursor,
                limit,
                orderBy: [{ timestamp: "asc" }],
                where: { sessionId: sessionId as Id<"browserSessions"> },
            });

            charge(spent, page.page);

            for (const row of page.page) {
                const exported = exportedAction(row, sessionId);

                spent.bytes += jsonBytes(exported);
                actions.push(exported);
            }

            actionCursor = page.isDone ? undefined : (page.continueCursor ?? undefined);

            if (actionCursor === undefined) {
                break;
            }
        }

        pending = pending.slice(1);
    }
};

/**
 * One page of the user's browser export: their sessions, then the sites a run asked them to clear, then their extensions, then each
 * session's actions, last as by far the largest, so a history cut at its pages or its bytes loses its newest actions first. `next`
 * is absent on the last page; the workflow asks again with it until it is. Every page stays within its budgets (`PAGE_BYTES`,
 * `READ_BYTES`, `QUERIES`) and every page makes progress, so the export always finishes.
 */
export const collectBrowserForExport = internalQuery
    // `cautious`: each row reckoned at the largest a row can be, for a page whose read passed the transaction's limit.
    .input({ cautious: v.optional(v.boolean()), cursor: v.optional(vBrowserExportCursor), userId: v.string().max(MAX_LENGTH.id) })
    .output(vBrowserExportPage)
    .query(async ({ args: { cautious = false, cursor, userId }, ctx }) => {
        const phase = cursor?.phase ?? "sessions";

        if (phase === "actions") {
            return await collectActionsPage(ctx, userId, cursor ?? { phase }, cautious);
        }

        const at = cursor?.page;

        if (phase === "sessions") {
            const { next, rows } = await collectRows(
                async (from, limit) => await ctx.db.browserSessions.findMany({ cursor: from, limit, where: { userId } }),
                exportedSession,
                at,
                cautious,
            );

            return { ...EMPTY_PAGE, next: next === undefined ? { phase: "humanChecks" } : { page: next, phase: "sessions" }, sessions: rows };
        }

        if (phase === "humanChecks") {
            const { next, rows } = await collectRows(
                async (from, limit) => await ctx.db.browserHumanChecks.findMany({ cursor: from, limit, where: { userId } }),
                exportedHumanCheck,
                at,
                cautious,
            );

            return { ...EMPTY_PAGE, humanChecks: rows, next: next === undefined ? { phase: "extensions" } : { page: next, phase: "humanChecks" } };
        }

        const { next, rows } = await collectRows(
            async (from, limit) => await ctx.db.browserExtensions.findMany({ cursor: from, limit, where: { userId } }),
            exportedExtension,
            at,
            cautious,
        );

        return { ...EMPTY_PAGE, extensions: rows, next: next === undefined ? { phase: "actions" } : { page: next, phase: "extensions" } };
    });

/**
 * One page of the export, read in this action's own request and stored at `key`; only its `next` cursor goes back to the workflow.
 * Nothing is stored once the run has stopped (`usage/gdpr.ts#exportRunStopped`: the account's deletion has begun, or the run's request
 * is no longer in flight), and a page whose write ends after it stopped is deleted again. Erasure lists the user's prefix only after its
 * deletion began, and the sweep lists the run's prefix only after it found the request ended, so each finds every page written before
 * then, and this removes the rest: a page written as the sweep releases the run's record is never left with no record to find it.
 */
export const storeBrowserExportPage = internalAction
    .input({ cursor: v.optional(vBrowserExportCursor), key: v.string(), runKey: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    // `bytes`: what the page's rows take in the export file (`export-pages.ts#browserPageFileBytes`), so the walker stops at its share.
    .output(v.object({ bytes: v.number(), next: v.optional(vBrowserExportCursor) }))
    .action(async ({ args: { cursor, key, runKey, userId }, ctx }) => {
        // The page's object is deleted whenever the run has stopped, before the write too: a retried step whose earlier attempt
        // stored the page but failed its check after the write would otherwise leave that object behind.
        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const read = async (cautious: boolean): Promise<BrowserExportPage> =>
            (await ctx.runQuery(internal.browser.gdpr.collectBrowserForExport, { cautious, cursor, userId })) as BrowserExportPage;
        // A page whose rows were larger than any read before them can pass the transaction's read limit: read again, cautiously
        // (a read that fails for another reason fails again, and the step's retry takes over). Logged, so the fallback's cause stays visible.
        const { next, ...rows } = await read(false).catch(async (error: unknown) => {
            gdprLogger.warn(`A browser export page (${cursor?.phase ?? "sessions"}) is read again cautiously`, error);

            return await read(true);
        });
        const blob = new Blob([JSON.stringify(rows)], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, { allowedContentTypes: ["application/json"], contentType: "application/json", maxSize: PAGE_MAX_BYTES }),
        );

        await stopIfRunStopped();

        const bytes = browserPageFileBytes(rows);

        return next === undefined ? { bytes } : { bytes, next };
    });

/** Objects one call of the account erasure's browser-page deletion removes at most. */
const USER_PAGES_DELETED_PER_CALL = 300;

/**
 * Deletes the objects under `prefix`, a listing at a time; none left is not an error. With `limit`, at most about that many go in one call
 * and the result says whether more may remain, so a prefix of any size is emptied by repeating the call (one step each) rather than in one
 * invocation.
 */
export const deleteObjectsUnder = async (
    storage: {
        delete: (key: string) => Promise<unknown>;
        list: (prefix: string, options: { limit: number }) => Promise<{ objects: { key: string }[]; truncated?: boolean }>;
    },
    prefix: string,
    limit: number = Infinity,
): Promise<boolean> => {
    let deleted = 0;

    for (;;) {
        const listing = await storage.list(prefix, { limit: 100 });

        await Promise.all(listing.objects.map(async (object) => await storage.delete(object.key)));
        deleted += listing.objects.length;

        if (!listing.truncated) {
            return false;
        }

        if (deleted >= limit) {
            return true;
        }
    }
};

/**
 * Deletes every page object under a run's `prefix`; any terminal path of the export, and the sweep of a dead run, call it. The sweep
 * passes the run's record (`runId`), released only once the pages are gone (`usage/gdpr.ts#releaseBrowserPages`).
 */
export const deleteBrowserExportPages = internalAction
    // `also`: a second prefix the run is done with (the removed hosts' pages, which outlive one run of the export).
    .input({
        also: v.optional(v.string()),
        prefix: v.string(),
        // The sweep of a dead run also names the request whose removed-host file it may have left (kept when the request completed).
        revocationsOf: v.optional(v.object({ requestId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })),
        runId: v.optional(v.id("usageExportRuns")),
    })
    .output(v.null())
    .action(async ({ args: { also, prefix, revocationsOf, runId }, ctx }) => {
        await deleteObjectsUnder(ctx.storage, prefix);

        if (also !== undefined) {
            await deleteObjectsUnder(ctx.storage, also);
        }

        // Before the record is released, so a delete that fails is found again by the next sweep.
        if (revocationsOf !== undefined) {
            await ctx.runAction(internal.public_api.gdpr.deleteRevocationsExportFile, revocationsOf);
        }

        if (runId !== undefined) {
            await ctx.runMutation(internal.usage.gdpr.releaseBrowserPages, { runId });
        }

        return null;
    });

/**
 * Account erasure: every browser page any of the user's export runs stored, under the user's prefix, so a run that was killed before
 * its cleanup leaves nothing past the deletion.
 */
export const deleteUserBrowserExportPages = internalAction
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .action(async ({ args: { userId }, ctx }) => {
        // A bounded batch a call: the deletion workflow repeats it, a step each, so leftovers of any number never stall one invocation.
        return { hasMore: await deleteObjectsUnder(ctx.storage, browserExportUserPrefix(userId), USER_PAGES_DELETED_PER_CALL) };
    });

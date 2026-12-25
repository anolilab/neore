/**
 * Develop mode: the threads a pull request is worked on in, linked both ways.
 *
 * A person starts on a pull request ("Work on this PR") and gets a thread with it attached, as its first turn; a coding
 * agent that opens one from a thread records it here, so the pull request lists the threads that worked on it and the
 * thread names the pull request it opened. `pullRequestThreads` is the link, one row per side.
 *
 * Every row is the caller's own, stamped from `ctx.user`. The address is checked against the driver's own repository
 * rules, and the URL is BUILT here from the host's web origin rather than taken from a client — a link the user clicks
 * cannot be pointed somewhere else.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requestSignIn, requestSignInIsGrant } from "../auth/lib/request-sign-in";
import { notTypedMarksOfStanding, signInStanding } from "../auth/lib/sign-in-standing";
import { hasNotTypedMarks } from "../lib/not-typed-text";
import { internalMutation, internalQuery } from "../_generated/server";
import { addMessagesHandler } from "../agent/messages";
import { PULL_REQUEST_OPENER } from "../chat/lib/app-written-prompts";
import { appWrittenTextPart } from "../chat/lib/attached-text";
import { insertThread } from "../agent/table-writes";
import { isValidBranchName } from "../coding-agents/commands";
import { ownerNewChatMode } from "../chat/lib/new-chat-mode";
import { authAction, authQuery, rateLimit } from "../lib/crpc";
import { isThreadLocked, LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { openHost } from "./open-host";
import { splitGithubRepo } from "./drivers/github";
import { requireComparison } from "./files-read";
import { HostApiError } from "./origin-fetch";
import { readFromHost } from "./read-host";
import { driverForAddress, driverForRepo, serverOf, serversOf } from "./host-drivers";
import { issuePartsOf, issueReferenceOf, parseIssueQuery } from "./issue-reference";
import { parsePullRequestReference } from "./pr-reference";
import { parsePullRequestUrl } from "./pull-request-url";
import { isServerRepo, serverHostOf } from "./repo-address";
import { vRequestNoun } from "./validators";
import { isInOrganizationScope, isSearchEligible } from "../agent/thread-search-plan";
import { isThreadArchived } from "../agent/thread-vector-archived";
import { rereadRelinkedLink, scheduleArchiveAfterClose } from "./pr-state";
import { MERGE_TIME_PRECISION_MS, noteMergeAttemptRow, pullRequestLinksOf, setThreadMergeOwed, settleMergedLinkRow, someLinkOfThread } from "./pr-thread-links";

/** Threads kept per pull request: a list, not a history. The newest are the ones anyone is working in. */
export const MAX_THREADS_PER_PULL_REQUEST = 50;
/**
 * Link rows read for one pull request. Above the live cap: links to deleted threads stay as rows, and they must not fill the
 * read and hide a link that was just made.
 */
const MAX_LINKS_READ_PER_PULL_REQUEST = 200;

const MAX_TITLE_CHARS = 200;

export const vPullRequestThread = v.object({
    baseBranch: v.optional(v.string()),
    createdAt: v.number(),
    headBranch: v.optional(v.string()),
    kind: v.union(v.literal("attached"), v.literal("linked"), v.literal("opened")),
    number: v.number(),
    repository: v.string(),
    // The word its host has for it, for the sentences around the link.
    requestNoun: vRequestNoun,
    statusReadAt: v.optional(v.number()),
    threadId: v.string(),
    title: v.string(),
    url: v.string(),
});

type PullRequestThread = Doc<"pullRequestThreads">;

/**
 * The title a link shows: the chat's current one, and none of it while the chat is locked, whatever the row stored.
 * Without the thread read, the stored title.
 */
export const shownTitle = (row: PullRequestThread, thread: Pick<Doc<"threads">, "lockedAt" | "title"> | null | undefined): string => {
    if (!thread) {
        return row.title;
    }

    return isThreadLocked(thread) ? LOCKED_THREAD_TITLE : (thread.title ?? row.title);
};

/** The row as the client reads it. Never the owner column: it is the caller's own by construction. */
export const toOutput = (row: PullRequestThread, thread?: Pick<Doc<"threads">, "lockedAt" | "title"> | null) => {
    return {
        ...(row.baseBranch !== undefined && { baseBranch: row.baseBranch }),
        createdAt: row.createdAt,
        ...(row.headBranch !== undefined && { headBranch: row.headBranch }),
        kind: row.kind,
        number: row.number,
        repository: row.repository,
        requestNoun: driverForAddress([], row.repository).view.requestNoun,
        ...(row.statusReadAt !== undefined && { statusReadAt: row.statusReadAt }),
        threadId: row.threadId,
        title: shownTitle(row, thread),
        url: row.url,
    };
};

/** An address its host's own rules accept, as rows hold it (`repo-address.ts`), and a whole number from 1. */
export const requireAddress = (repo: string, number: number): { number: number; repository: string } => {
    if (serverHostOf(repo) === null ? !splitGithubRepo(repo) : !isServerRepo(repo)) {
        throw new LunoraError("BAD_REQUEST", "Not a repository address this host serves");
    }

    if (!Number.isSafeInteger(number) || number < 1) {
        throw new LunoraError("BAD_REQUEST", "Not a pull request number");
    }

    // No host tells `Octo/Hello` from `octo/hello`, so neither do the links.
    return { number, repository: repo.toLowerCase() };
};

const requireBranch = (branch: string | undefined): string | undefined => {
    if (branch === undefined) {
        return undefined;
    }

    if (!isValidBranchName(branch)) {
        throw new LunoraError("BAD_REQUEST", "Not a branch name");
    }

    return branch;
};

/** The pull request's page on its host: built by the host's driver, never taken from a client. */
export const pullRequestUrlOf = async (ctx: Pick<QueryCtx, "db">, userId: string, ref: { number: number; repository: string }): Promise<string> => {
    const driver = await driverForRepo(ctx, userId, ref.repository);

    return driver.pullRequestUrl(ref);
};

export const linksFor = async (ctx: QueryCtx | MutationCtx, userId: string, repo: string, number: number): Promise<PullRequestThread[]> =>
    await ctx.db
        .query("pullRequestThreads")
        .withIndex("by_user_and_repository_number", (q) => q.eq("userId", userId).eq("repository", repo).eq("number", number))
        .take(MAX_LINKS_READ_PER_PULL_REQUEST);

/** Threads a search lists first for one pull request or issue reference. */
const MAX_REFERENCE_THREADS = 10;
/** Threads read to find them: each is a whole row, so a run of ineligible ones (other workspaces, locked) stops the read early. */
const MAX_REFERENCE_THREAD_READS = 3 * MAX_REFERENCE_THREADS;
/** Issue link rows read for one query: a number or key can name issues of many repositories or workspaces. */
const MAX_ISSUE_LINKS_READ = 200;

/**
 * The threads of `rows` that search may list, newest link first, each once. A thread search may not list (`isSearchEligible`:
 * deleted, temporary, locked) is left out, as is one in `seen`, which the reads add to.
 */
const eligibleThreadsOfLinks = async <Row extends { createdAt: number; threadDeleted?: boolean; threadId: Id<"threads"> }>(
    ctx: QueryCtx,
    userId: string,
    rows: Row[],
    organizationId: string | null | undefined,
    seen: Set<string>,
): Promise<{ row: Row; thread: Doc<"threads"> }[]> => {
    const found: { row: Row; thread: Doc<"threads"> }[] = [];
    let reads = 0;

    const newestFirst = rows.toSorted((a, b) => b.createdAt - a.createdAt);

    for (const row of newestFirst) {
        if (found.length >= MAX_REFERENCE_THREADS || reads >= MAX_REFERENCE_THREAD_READS) {
            break;
        }

        if (row.threadDeleted === true || seen.has(row.threadId)) {
            continue;
        }

        seen.add(row.threadId);
        reads += 1;

        const thread = await ctx.db.get("threads", row.threadId);

        if (thread?.userId === userId && isSearchEligible(thread) && isInOrganizationScope(thread, organizationId)) {
            found.push({ row, thread });
        }
    }

    return found;
};

const pullRequestRowsFor = async (ctx: QueryCtx, userId: string, query: string): Promise<PullRequestThread[]> => {
    const reference = parsePullRequestReference(query);

    if (!reference) {
        return [];
    }

    const { number, repository } = reference;

    // Newest first in the index too, so a pull request with more links than the read takes still finds its newest threads.
    return repository === undefined
        ? await ctx.db
              .query("pullRequestThreads")
              .withIndex("by_user_and_number", (q) => q.eq("userId", userId).eq("number", number))
              .order("desc")
              .take(MAX_LINKS_READ_PER_PULL_REQUEST)
        : await ctx.db
              .query("pullRequestThreads")
              .withIndex("by_user_and_repository_number", (q) => q.eq("userId", userId).eq("repository", repository).eq("number", number))
              .order("desc")
              .take(MAX_LINKS_READ_PER_PULL_REQUEST);
};

const issueRowsFor = async (ctx: QueryCtx, userId: string, query: string): Promise<Doc<"threadIssueLinks">[]> => {
    const reference = parseIssueQuery(query);

    if (!reference) {
        return [];
    }

    if ("number" in reference) {
        return await ctx.db
            .query("threadIssueLinks")
            .withIndex("by_user_and_number", (q) => q.eq("userId", userId).eq("number", reference.number))
            .order("desc")
            .take(MAX_ISSUE_LINKS_READ);
    }

    const { hostOrigin, key, url } = reference;

    // A link names one issue: the same key on another host or workspace is another one.
    const rows = await ctx.db
        .query("threadIssueLinks")
        .withIndex("by_user_and_key_url", (q) => {
            const named = q.eq("userId", userId).eq("key", key);

            return url === undefined ? named : named.eq("url", url);
        })
        .order("desc")
        .take(MAX_ISSUE_LINKS_READ);

    return hostOrigin === undefined ? rows : rows.filter((row) => row.hostOrigin === hostOrigin);
};

export type ReferencedThread = ({ issue: string } | { number: number; repository: string }) & { thread: Doc<"threads"> };

/**
 * The caller's threads linked to the pull request or issue `query` names (`parsePullRequestReference`, `parseIssueQuery`):
 * pull request matches first, then issue matches, each thread once. Search lists them above its title matches. A query
 * that is neither reads nothing.
 */
export const threadsLinkedToReference = async (
    ctx: QueryCtx,
    userId: string,
    query: string,
    /** As the thread list takes it: a workspace, `null` for the personal space, absent for all. */
    organizationId?: string | null,
): Promise<ReferencedThread[]> => {
    const seen = new Set<string>();
    const pulls = await eligibleThreadsOfLinks(ctx, userId, await pullRequestRowsFor(ctx, userId, query), organizationId, seen);
    const issues = await eligibleThreadsOfLinks(ctx, userId, await issueRowsFor(ctx, userId, query), organizationId, seen);

    return [
        ...pulls.map(({ row, thread }) => {
            return { number: row.number, repository: row.repository, thread };
        }),
        ...issues.map(({ row, thread }) => {
            return { issue: issueReferenceOf(row), thread };
        }),
    ];
};

/** The links whose thread is still there and not deleted; a link to one that is not is dead. */
export const partitionLinks = async (
    ctx: QueryCtx | MutationCtx,
    rows: PullRequestThread[],
): Promise<{ dead: PullRequestThread[]; live: PullRequestThread[]; threads: ReadonlyMap<string, Doc<"threads"> | null> }> => {
    const dead: PullRequestThread[] = [];
    const live: PullRequestThread[] = [];
    // Several links can sit on one thread: read each thread once per call.
    const threads = new Map<string, Doc<"threads"> | null>();

    for (const row of rows) {
        if (!threads.has(row.threadId)) {
            threads.set(row.threadId, await ctx.db.get("threads", row.threadId));
        }

        const thread = threads.get(row.threadId);

        (thread && thread.deleted !== true ? live : dead).push(row);
    }

    return { dead, live, threads };
};

/**
 * The thread-start write, run only after `startWorkOnPullRequest` has held the pull request to the comparison the person
 * confirmed. The sign-in facts are the caller's, read by the action (an internal mutation has no caller): they decide
 * whether the owner's `full` default may reach the new thread, exactly as `callerRestrictsFull` does.
 */
export const recordWorkOnPullRequest = internalMutation
    .input({
        baseBranch: v.string().max(MAX_LENGTH.short),
        headBranch: v.optional(v.string().max(MAX_LENGTH.short)),
        impersonated: v.boolean(),
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.key),
        signIn: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string().max(MAX_LENGTH.id),
        viaGrant: v.boolean(),
    })
    .output(v.object({ created: v.boolean(), threadId: v.string() }))
    .mutation(async ({ args, ctx }) => {
        const address = requireAddress(args.repository, args.number);
        const baseBranch = requireBranch(args.baseBranch);
        const headBranch = requireBranch(args.headBranch);
        const { userId } = args;
        const { dead, live } = await partitionLinks(ctx, await linksFor(ctx, userId, address.repository, address.number));
        const attached = live.find((row) => row.kind === "attached");

        // A thread that was deleted leaves its link behind (a soft delete does); clear it and start fresh.
        const deadAttached = dead.filter((row) => row.kind === "attached");

        for (const link of deadAttached) {
            await ctx.db.delete("pullRequestThreads", link._id);
        }

        if (attached) {
            await rereadRelinkedLink(ctx, attached);
            ctx.log.event("source_control.start_work_on_pull_request", { clearedDeadLinks: deadAttached.length, created: false });

            return { created: false, threadId: attached.threadId };
        }

        const title = `Work on ${address.repository}#${String(address.number)}`.slice(0, MAX_TITLE_CHARS);
        const url = await pullRequestUrlOf(ctx, userId, address);
        const { now } = ctx;
        // A new chat starts in the owner's default mode (`ownerNewChatMode`), read before the thread is written.
        const permissionMode = await ownerNewChatMode(ctx, userId, async () => await callerRestrictsFullBy(ctx, args));
        const threadId = await insertThread(ctx.db, {
            createdBy: userId,
            mode: "text",
            ...(permissionMode && { permissionMode }),
            status: "active",
            tags: ["chat", "develop"],
            title,
            updatedAt: now,
            userId,
        });
        const created = await ctx.db.get("threads", threadId);

        // The same audit record any other new thread gets (`chat.createThread`, through `lib/document-history.ts`).
        if (created) {
            await ctx.db.insert("documentHistory", {
                attribution: { action: "insert", source: "manual" },
                doc: created,
                documentId: threadId,
                isDeleted: false,
                tableName: "threads",
                ts: now,
                userId,
            });
        }

        // The pull request is the thread's first turn: the agent that reads it knows what it is working on. The app wrote it,
        // so it is no prompt the person typed.
        await addMessagesHandler(ctx, {
            fromUser: true,
            messages: [{ message: { content: [appWrittenTextPart(`${PULL_REQUEST_OPENER}${url}`)], role: "user" }, status: "success" }],
            threadId,
            userId,
        });

        await ctx.db.insert("pullRequestThreads", {
            ...(baseBranch !== undefined && { baseBranch }),
            createdAt: now,
            ...(headBranch !== undefined && { headBranch }),
            kind: "attached",
            number: address.number,
            repository: address.repository,
            threadId,
            title,
            url,
            userId,
        });

        ctx.log.event("source_control.start_work_on_pull_request", { clearedDeadLinks: deadAttached.length, created: true });

        return { created: true, threadId };
    });

/** `callerRestrictsFull` for a caller the action read: an admin acting as the owner, a grant, or a sign-in that is not verifiably the owner's own. */
const callerRestrictsFullBy = async (
    ctx: MutationCtx,
    caller: { impersonated: boolean; signIn?: string; userId: string; viaGrant: boolean },
): Promise<boolean> => {
    if (caller.impersonated || caller.viaGrant || caller.signIn === undefined) {
        return true;
    }

    // From the primary: a replica can still hold a session just ended.
    const session = await ctx.db.session.findFirst({ consistency: "primary", where: { _id: caller.signIn as Id<"session"> } }).catch(() => null);

    return hasNotTypedMarks(notTypedMarksOfStanding(signInStanding(session, { now: ctx.now, userId: caller.userId, viaGrant: false })));
};

const HELD_FAILURE_CODE = {
    forbidden: "FORBIDDEN",
    // Not INTERNAL: Lunora strips the data of an internal error, and the page names a host outage from `data.code`.
    host_error: "SERVICE_UNAVAILABLE",
    needs_reconnect: "FORBIDDEN",
    not_connected: "FORBIDDEN",
    not_found: "NOT_FOUND",
    rate_limited: "TOO_MANY_REQUESTS",
} as const;

/**
 * "Work on this PR": a thread of yours with the pull request attached, as its first turn. The second click attaches
 * nothing and opens nothing — it names the thread already working on it, so a double click cannot make two.
 *
 * `expected` is the comparison the person confirmed the branches against. A start that waited (offline, paused) is held to
 * it: the host is asked for the current one, and a pull request retargeted or pushed meanwhile is refused (a conflict) before
 * any thread or link is written, so the link never records a base the pull request has left. `confirmedBy` is the account that confirmed it:
 * a start that waited (paused offline) and resumes under another sign-in creates nothing.
 */
export const startWorkOnPullRequest = authAction
    .use(rateLimit("chat/create"))
    .input({
        confirmedBy: v.string().max(MAX_LENGTH.id),
        expected: v.object({
            baseBranch: v.string().max(MAX_LENGTH.short),
            baseSha: v.string().min(1).max(MAX_LENGTH.short),
            headSha: v.string().max(MAX_LENGTH.short),
        }),
        headBranch: v.optional(v.string().max(MAX_LENGTH.short)),
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.key),
    })
    .output(v.object({ created: v.boolean(), threadId: v.string() }))
    .action(async ({ args, ctx }) => {
        const address = requireAddress(args.repository, args.number);

        requireBranch(args.headBranch);

        // Before any host call or write: the thread and its first message belong to whoever authenticates the call.
        if (args.confirmedBy !== ctx.user.userId) {
            throw new LunoraError("CONFLICT", "You were signed in to another account when you confirmed this. Nothing was started.");
        }

        const { driver, readToken } = await openHost(ctx, ctx.user.userId, address.repository);
        const token = await readToken();
        const held = await readFromHost(driver, token, async (request) => {
            try {
                await requireComparison(driver, request, address, args.expected);

                // The source branch is stored on the link and exported with the user's data: it is the host's, not the client's word.
                if (args.headBranch !== undefined) {
                    const pull = await driver.getPullRequest(request, address);

                    // The same read names the current target too: a retarget between the two reads is as much a move as a new source branch.
                    if (
                        pull.headBranch !== args.headBranch ||
                        pull.baseBranch !== args.expected.baseBranch ||
                        // A host read that names no base commit confirms nothing: it is not a match, as in the comparison check.
                        pull.baseSha === undefined ||
                        pull.baseSha === "" ||
                        pull.baseSha !== args.expected.baseSha ||
                        pull.headSha !== args.expected.headSha
                    ) {
                        return { moved: true };
                    }
                }
            } catch (error) {
                // The one refusal that means the pull request moved (409): any other failure is the host's own answer, kept as it is.
                if (error instanceof HostApiError && error.status === 409) {
                    return { moved: true };
                }

                throw error;
            }

            return { moved: false };
        });

        ctx.log.event("source_control.start_work_on_pull_request_checked", { held: held.status });

        // A read the host refused says why (access, sign-in, rate limit): the page words it, so it is not reported as a moved pull request.
        if (held.status !== "ok") {
            throw new LunoraError(HELD_FAILURE_CODE[held.status], "The host did not answer the check of this pull request", {
                data: { code: `host_${held.status}` },
            });
        }

        if (held.moved) {
            throw new LunoraError("CONFLICT", "The pull request changed since it was shown. Refresh and try again.");
        }

        const identity = await ctx.auth.getIdentity();

        return await ctx.runMutation(internal.source_control.pr_threads.recordWorkOnPullRequest, {
            baseBranch: args.expected.baseBranch,
            ...(args.headBranch !== undefined && { headBranch: args.headBranch }),
            impersonated: Boolean(ctx.user.impersonatedBy),
            number: address.number,
            repository: address.repository,
            ...(requestSignIn(identity) !== undefined && { signIn: requestSignIn(identity) }),
            userId: ctx.user.userId,
            viaGrant: requestSignInIsGrant(identity),
        });
    });

/** Every thread working on one pull request, newest first. Both kinds: the one you started and the ones a run opened it from. */
export const listForPullRequest = authQuery
    .input({ number: v.number(), repository: v.string().max(MAX_LENGTH.key) })
    .output(v.array(vPullRequestThread))
    .query(async ({ args, ctx }) => {
        const address = requireAddress(args.repository, args.number);
        const { live: rows, threads } = await partitionLinks(ctx, await linksFor(ctx, ctx.user.userId, address.repository, address.number));

        // Newest first; the id breaks a tie so two rows saved in the same millisecond still read in one order.
        return rows
            .toSorted((left, right) => right.createdAt - left.createdAt || right._id.localeCompare(left._id))
            .map((row) => toOutput(row, threads.get(row.threadId)));
    });

/** The palette's first rows for a query that names a pull request or an issue: the caller's threads linked to it (`threadsLinkedToReference`). */
export const findThreadsByReference = authQuery
    .input({ query: v.string().max(MAX_LENGTH.long) })
    .output(
        v.array(
            v.object({
                archived: v.boolean(),
                // Set on an issue match. The two fields a pull request match is named by are filled then too: a tab loaded
                // before issue matches existed shows them.
                issue: v.optional(v.string()),
                number: v.number(),
                projectId: v.optional(v.string()),
                repository: v.string(),
                threadId: v.string(),
                title: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const linked = await threadsLinkedToReference(ctx, ctx.user.userId, args.query);

        ctx.log.event("source_control.find_threads_by_reference", { found: linked.length });

        return linked.map(({ thread, ...match }) => {
            return {
                ...("issue" in match ? { issue: match.issue, ...issuePartsOf(match.issue) } : match),
                archived: isThreadArchived(thread),
                ...(thread.projectId && { projectId: thread.projectId }),
                threadId: thread._id,
                ...(thread.title && { title: thread.title }),
            };
        });
    });

/** The pull request one thread was attached to or opened, or `null` for a thread that has none. */
export const getForThread = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vPullRequestThread, v.null()))
    .query(async ({ args, ctx }) => {
        const rows = await ctx.db
            .query("pullRequestThreads")
            .withIndex("by_user_and_threadId", (q) => q.eq("userId", ctx.user.userId).eq("threadId", args.threadId as Id<"threads">))
            .take(MAX_THREADS_PER_PULL_REQUEST);
        // A thread can hold a few links (it attached one pull request and opened another): the newest speaks for it.
        const row = rows.toSorted((left, right) => right.createdAt - left.createdAt || right._id.localeCompare(left._id))[0] ?? null;

        if (row === null) {
            return null;
        }

        const { live, threads } = await partitionLinks(ctx, [row]);

        return live.length === 0 ? null : toOutput(row, threads.get(row.threadId));
    });

/**
 * A coding agent opened a pull request from this thread. Internal: the run reports it, so nobody can attach a pull
 * request to a thread that did not open it — and the thread must be the run owner's own.
 */
export const recordOpenedPullRequest = internalMutation
    .input({ prUrl: v.string().max(MAX_LENGTH.url), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ created: v.boolean(), threadId: v.string() }))
    .mutation(async ({ args, ctx }) => {
        const opened = parsePullRequestUrl(args.prUrl);

        if (opened === null) {
            throw new LunoraError("BAD_REQUEST", "Not a pull request address");
        }

        const address = requireAddress(opened.repository, opened.number);

        // The run names the page: only one on a host the person reads from becomes something they click.
        if (serverHostOf(address.repository) !== null && serverOf(await serversOf(ctx, args.userId), address.repository) === undefined) {
            throw new LunoraError("BAD_REQUEST", "Not a pull request on a connected host");
        }

        const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

        if (!thread || thread.deleted === true) {
            throw new LunoraError("NOT_FOUND", "That thread is not there");
        }

        if (thread.userId !== args.userId) {
            throw new LunoraError("FORBIDDEN", "That thread belongs to someone else");
        }

        const openedLinks = await linksFor(ctx, args.userId, address.repository, address.number);
        const { live: openedLive } = await partitionLinks(ctx, openedLinks);
        const recorded = openedLive.find((row) => row.kind === "opened");

        if (recorded) {
            return { created: false, threadId: recorded.threadId };
        }

        await ctx.db.insert("pullRequestThreads", {
            createdAt: ctx.now,
            kind: "opened",
            number: address.number,
            repository: address.repository,
            threadId: args.threadId as Id<"threads">,
            // A locked chat's title is its content: the row keeps the address instead, and a read shows the live title.
            title: isThreadLocked(thread)
                ? `${address.repository}#${String(address.number)}`
                : (thread.title ?? `${address.repository}#${String(address.number)}`),
            url: await pullRequestUrlOf(ctx, args.userId, address),
            userId: args.userId,
        });

        return { created: true, threadId: args.threadId };
    });

/** A link stamped this recently is not rewritten by a repeat view: it already sits at the back of the rotation. */
const STATUS_STAMP_WINDOW_MS = 5 * 60 * 1000;

/**
 * Stamps the links to one pull request as read from the host, now. The chat header reads the least recently read links
 * first, so every link is reached over the views of its chat. The address is canonical (the caller canonicalizes it).
 */
export const recordStatusRead = internalMutation
    .input({
        number: v.number(),
        /** When the host was asked: a link created after it was not part of that read, so it is not stamped. */
        readStartedAt: v.optional(v.number()),
        repository: v.string().max(MAX_LENGTH.short),
        threadId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // Only the viewing chat's own links are stamped, so they are read through that chat's index, paged, and the pull
        // request's other links are never touched.
        await someLinkOfThread(ctx, args.userId, args.threadId as Id<"threads">, async (link) => {
            if (link.repository !== args.repository || link.number !== args.number) {
                return false;
            }

            // A row stamped inside the window already sits at the back of the rotation: a repeat view does not rewrite it.
            const stampedRecently = link.statusReadAt !== undefined && ctx.now - link.statusReadAt < STATUS_STAMP_WINDOW_MS;

            // A link made after the host was asked was not part of its answer, so it is not marked as read.
            const madeAfterRead = args.readStartedAt !== undefined && link.createdAt > args.readStartedAt;

            if (!stampedRecently && !madeAfterRead) {
                await ctx.db.patch("pullRequestThreads", link._id, { statusReadAt: ctx.now });
            }

            return false;
        });

        return null;
    });

/**
 * Notes that an owed link's archive attempt failed before it could answer, so the next read's batch reaches the other owed
 * chats first. Internal: the caller runs it after the attempt's own transaction rolled back, so only the stamp is written.
 */
export const noteMergeAttempt = internalMutation
    .input({ linkId: v.id("pullRequestThreads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await noteMergeAttemptRow(ctx, args.linkId, ctx.now);

        return null;
    });

/**
 * The owner's links to a pull request read merged, when the host says so without a merge time. The state is all it writes: no merge is
 * recorded, so nothing archives for it. Internal: called by the status read for the owner only.
 */
export const noteLinksMerged = internalMutation
    .input({ number: v.number(), repository: v.string().max(MAX_LENGTH.short), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const links = await pullRequestLinksOf(ctx, args.userId, args.repository, args.number);

        for (const link of links) {
            if (link.state === "merged") {
                continue;
            }

            await ctx.db.patch("pullRequestThreads", link._id, { state: "merged" });
            // A link that just became closed or merged may let an idle chat archive, so its archive job runs now (as recordLinkState does).
            await scheduleArchiveAfterClose(ctx, link);
        }

        return null;
    });

/** Whether the owner's merged-chat archiving is on, so a merge can be ordered against its opt-in: the merge action reads the host's time only then. */
export const mergedArchiveOn = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .unique();

        return settings?.autoArchiveMergedChats === true && settings.autoArchiveMergedChatsSince !== undefined;
    });

/** A link that still owes an archive attempt for a merge. */
interface OwedLink {
    lastAttemptAt: number;
    linkId: Id<"pullRequestThreads">;
    threadId: Id<"threads">;
}

/** Links marked per recording page: each page is one bounded mutation, so a pull request's whole link history is never one transaction. */
const RECORD_PAGE_LINKS = 100;

const mergeArgsFields = {
    /** The merge's lower-bound time: the setting's opt-in is compared with it. */
    mergedAt: v.optional(v.number()),
    /** The merge's upper-bound time: a link created at or after it was not part of the merge. Absent: `mergedAt` plus a second. */
    mergedBefore: v.optional(v.number()),
    /** False when `mergedBefore` is not the host's bound (the host gave no merge time): it orders the links, but it is not stored. */
    mergedBeforeIsHostBound: v.optional(v.boolean()),
    number: v.number(),
    /** When the recording walk first saw the merge. The merge came before that, so this bounds it from above on every page of the walk. */
    recordedAt: v.optional(v.number()),
    repository: v.string().max(MAX_LENGTH.short),
    userId: v.string().max(MAX_LENGTH.id),
};

/** The merge's times and the owner's setting, read once per recording mutation. */
interface MergeMark {
    mergedAt: number;
    mergedBefore: number;
    recordedAt: number;
    settingOn: boolean;
    since: number | undefined;
    storeBound: boolean;
}

const mergeMarkOf = async (
    ctx: MutationCtx,
    args: { mergedAt?: number; mergedBefore?: number; mergedBeforeIsHostBound?: boolean; recordedAt?: number; userId: string },
): Promise<MergeMark> => {
    const mergedAt = args.mergedAt ?? ctx.now;
    const mergedBefore = args.mergedBefore ?? mergedAt + MERGE_TIME_PRECISION_MS;
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .unique();
    const since = settings?.autoArchiveMergedChatsSince;

    return {
        mergedAt,
        mergedBefore,
        recordedAt: args.recordedAt ?? ctx.now,
        // A merge owes an archive only when the setting is on and the merge came after the owner turned it on.
        settingOn: settings?.autoArchiveMergedChats === true && since !== undefined,
        since,
        // The bound is stored only when the host gave the merge time: a bound made from the request time says nothing about when the
        // merge happened, so the reopen guard must not decline on it.
        storeBound: args.mergedBeforeIsHostBound !== false,
    };
};

/**
 * Marks one link as merged, once, and settles it when no archive is owed. Returns the link when it still owes an archive attempt.
 */
const markLinkMerged = async (ctx: MutationCtx, link: Doc<"pullRequestThreads">, merge: MergeMark): Promise<OwedLink | undefined> => {
    if (link.mergedAt === undefined) {
        if (link.createdAt >= merge.mergedBefore) {
            // Made after the merge, so it owes no archive; the host's merge still holds for its pull request, so its state says merged
            // and it does not keep another chat open (`pr-state.ts`).
            if (link.state !== "merged") {
                await ctx.db.patch("pullRequestThreads", link._id, { state: "merged" });
            }

            return undefined;
        }

        await ctx.db.patch("pullRequestThreads", link._id, {
            mergedAt: merge.mergedAt,
            mergeRecordedAt: merge.recordedAt,
            state: "merged",
            ...(merge.storeBound && { mergedBefore: merge.mergedBefore }),
        });
    } else {
        // A link marked earlier keeps its merge time. A relink may have reset its state to open, but the host's merge still holds.
        if (link.state !== "merged") {
            await ctx.db.patch("pullRequestThreads", link._id, { state: "merged" });
        }

        if (link.mergeSettledAt !== undefined) {
            return undefined;
        }
    }

    // Judged on the link's own merge time, once stored: a later read with a less precise time cannot retract a merge that already
    // proved it came after the opt-in. With the setting off (or the merge before the opt-in), the link settles here.
    const eligibleAt = link.mergedAt ?? merge.mergedAt;

    if (!merge.settingOn || merge.since === undefined || eligibleAt < merge.since) {
        await settleMergedLinkRow(ctx, link._id, ctx.now);

        return undefined;
    }

    // The chat now owes an archive attempt: flagged before the link is returned, so the sweep reads this chat's links for it.
    await setThreadMergeOwed(ctx, link.threadId, true);

    return { lastAttemptAt: link.mergeAttemptedAt ?? 0, linkId: link._id, threadId: link.threadId };
};

/**
 * Records that a pull request was seen merged, one bounded page of its links per call. Internal: the merge action and the status
 * read call it page by page, passing the cursor back, and archive the chats each page owes (see `source-control/pr-merged.ts`).
 * A page's owed links are least recently attempted first; across pages the caller keeps its own order.
 */
export const recordPullRequestMergedPage = internalMutation
    .input({
        ...mergeArgsFields,
        cursor: v.optional(v.union(v.string(), v.null())),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            owed: v.array(v.object({ lastAttemptAt: v.number(), linkId: v.id("pullRequestThreads"), threadId: v.id("threads") })),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const merge = await mergeMarkOf(ctx, args);
        const page = await ctx.db
            .query("pullRequestThreads")
            .withIndex("by_user_and_repository_number", (q) => q.eq("userId", args.userId).eq("repository", args.repository).eq("number", args.number))
            .paginate({ cursor: args.cursor ?? null, numItems: RECORD_PAGE_LINKS });
        const owed: OwedLink[] = [];

        for (const link of page.page) {
            const entry = await markLinkMerged(ctx, link, merge);

            if (entry !== undefined) {
                owed.push(entry);
            }
        }

        // Least recently attempted first. The caller orders the owed links of every page together.
        owed.sort((a, b) => a.lastAttemptAt - b.lastAttemptAt);

        return {
            continueCursor: page.continueCursor,
            isDone: page.isDone,
            owed: owed.map((link) => {
                return { lastAttemptAt: link.lastAttemptAt, linkId: link.linkId, threadId: link.threadId };
            }),
        };
    });

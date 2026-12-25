/**
 * Work on an issue from Develop: the chats linked to it (`threadIssueLinks`), and a new one with the issue as its first turn.
 *
 * The issue is read from the host with the person's own connection when the chat is made, never taken from the page. Its title, body
 * and comments are text strangers wrote: they go in as an attached page, the part that quotes such text as untrusted and that every
 * check for it knows. Nothing runs by itself: the page puts the request into the chat's message box, for the person to read and send.
 *
 * The other choice is a coding agent on one of the person's computers, in a checkout of the repository (`host-turn.ts`): its chat starts
 * with the whole request, the same evidence quoted in it, and it goes to work at once.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { isThreadArchived } from "../agent/thread-vector-archived";
import { formatPageContextPart, PAGE_CONTEXT_LIMITS, vPageContext } from "../chat/lib/page-context";
import { authAction, authQuery, rateLimit } from "../lib/crpc";
import { getUserTier } from "../lib/rate-limiter";
import { isThreadLocked, LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { callerOf, openDevelopChat, vCaller } from "./develop-chat";
import { checkHostTarget, startHostTurn, unavailableReason, vHostRunner, vUnavailable } from "./host-turn";
import { readIssues, vIssueReadFailed } from "./issue-functions";
import { addIssueLinks } from "./issue-links";
import type { ReadComments } from "./issue-prompt";
import { buildHostIssuePrompt, issueEvidence, issueEvidenceText } from "./issue-prompt";
import type { IssueReader } from "./issue-reader";
import type { IssueLink } from "./issue-reference";
import { isIssueOf, issueReferenceOf, parseIssueLink } from "./issue-reference";
import type { IssueDetail, IssueRef } from "./issue-types";
import type { HostRequest } from "./origin-fetch";

/** Chats listed for one issue, the newest: the ones anyone is working in. */
const MAX_CHATS_PER_ISSUE = 20;
/** Link rows read for them: a chat that was deleted leaves its link, which must not hide one that was just made. */
const MAX_LINKS_READ_PER_ISSUE = 100;
/** Comment pages read for a new chat from a host that cannot give the newest ones. */
const MAX_COMMENT_PAGES = 5;

type IssueChat = { link: Doc<"threadIssueLinks">; thread: Doc<"threads"> };

/**
 * The chat a second start is answered with: one that was opened to work on the issue and can still be worked in. A chat that only names
 * the issue is about something else, and an archived or locked one is put away.
 */
const isWorkChat = ({ link, thread }: IssueChat): boolean => link.startedWork === true && !isThreadArchived(thread) && !isThreadLocked(thread);

/**
 * The issue at `url`, held to the reference the host is asked for. One identity, from the page's address, for the list of chats, for the
 * chat a start is answered with and for the link of a new one: the host may name a moved repository another way.
 */
const requireIssue = (url: string, ref: { number: number; repository: string }): IssueLink => {
    const issue = parseIssueLink(url);

    if (issue === null || !isIssueOf(issue, ref)) {
        throw new LunoraError("BAD_REQUEST", "Not the page of that issue");
    }

    return issue;
};

/** The issue at an address `requireIssue` has built. */
const requireStoredIssue = (url: string): IssueLink => {
    const issue = parseIssueLink(url);

    if (!issue) {
        throw new LunoraError("BAD_REQUEST", "Not an issue's page");
    }

    return issue;
};

/** An issue with the comments that say where it stands now, or as many as can be read. */
const readIssueToWorkOn = async (issues: IssueReader, request: HostRequest, ref: IssueRef): Promise<{ comments: ReadComments; detail: IssueDetail }> => {
    const { comments: first, detail } = await issues.getIssue(request, ref);

    if (first.hasMore && issues.listNewestComments) {
        return { comments: { items: await issues.listNewestComments(request, ref), missing: "older" }, detail };
    }

    const items = [...first.items];
    let next = first;

    for (let page = 1; page < MAX_COMMENT_PAGES && next.hasMore && next.endCursor !== null; page += 1) {
        next = await issues.listComments(request, ref, next.endCursor);
        items.push(...next.items);
    }

    return { comments: { items, missing: next.hasMore ? "newer" : null }, detail };
};

/** The caller's chats linked to one issue that are still there, newest link first. */
const chatsOfIssue = async (ctx: Pick<QueryCtx, "db">, userId: string, issue: Pick<IssueLink, "key" | "url">): Promise<IssueChat[]> => {
    const links = await ctx.db
        .query("threadIssueLinks")
        .withIndex("by_user_and_key_url", (q) => q.eq("userId", userId).eq("key", issue.key).eq("url", issue.url))
        .order("desc")
        .take(MAX_LINKS_READ_PER_ISSUE);
    const chats: IssueChat[] = [];

    for (const link of links) {
        const thread = await ctx.db.get("threads", link.threadId);

        if (thread?.userId === userId && !thread.deleted && !thread.isTemporary) {
            chats.push({ link, thread });
        }

        if (chats.length === MAX_CHATS_PER_ISSUE) {
            break;
        }
    }

    return chats;
};

/** The caller's chats linked to the issue at `url` (its page on the host), newest first. An address that is no issue's has none. */
export const listChatsForIssue = authQuery
    .input({ url: v.string().max(MAX_LENGTH.url) })
    .output(
        v.array(
            v.object({
                archived: v.boolean(),
                createdAt: v.number(),
                /** Who linked it: the owner (a pasted link, or the start from here), or the agent of the chat. */
                createdBy: v.union(v.literal("owner"), v.literal("agent")),
                /** Opened to work on the issue and still open: the one a start is answered with. */
                current: v.boolean(),
                threadId: v.string(),
                title: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const issue = parseIssueLink(args.url);

        if (!issue) {
            return [];
        }

        const chats = await chatsOfIssue(ctx, ctx.user.userId, issue);

        return chats.map((chat) => {
            const { link, thread } = chat;
            const title = isThreadLocked(thread) ? LOCKED_THREAD_TITLE : thread.title;

            return {
                archived: isThreadArchived(thread),
                createdAt: link.createdAt,
                createdBy: link.createdBy,
                current: isWorkChat(chat),
                threadId: thread._id as string,
                ...(title !== undefined && { title }),
            };
        });
    });

/** The caller's chat that a start on the issue is answered with. */
const workChatOf = async (ctx: Pick<QueryCtx, "db">, userId: string, url: string): Promise<string | undefined> => {
    const issue = parseIssueLink(url);
    const chats = issue ? await chatsOfIssue(ctx, userId, issue) : [];

    return chats.find((chat) => isWorkChat(chat))?.thread._id;
};

/** The chat of `userId` that a start on the issue is answered with, or `null`. Asked before the host is, so a second click costs it nothing. */
export const workChatOnIssue = internalQuery
    .input({ url: v.string().max(MAX_LENGTH.url), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args, ctx }) => (await workChatOf(ctx, args.userId, args.url)) ?? null);

const vStarted = v.object({ created: v.boolean(), threadId: v.string() });

/** The cloud chat's write, run only after `startWorkOnIssue` has read the issue. Names the chat on it that came first, unless `another` was asked for. */
export const recordWorkOnIssue = internalMutation
    .input({ another: v.boolean(), page: vPageContext, url: v.string().max(MAX_LENGTH.url), ...vCaller })
    .output(vStarted)
    .mutation(async ({ args, ctx }) => {
        const issue = requireStoredIssue(args.url);
        const existing = args.another ? undefined : await workChatOf(ctx, args.userId, issue.url);

        // Asked again: two starts can both have found none and read the host side by side.
        if (existing !== undefined) {
            return { created: false, threadId: existing };
        }

        const threadId = await openDevelopChat(ctx, args, {
            content: [formatPageContextPart(args.page)],
            neverFull: true,
            title: `Work on ${issueReferenceOf(issue)}`,
        });

        await addIssueLinks(ctx, { createdBy: "owner", issues: [issue], startedWork: true, threadId, userId: args.userId });

        return { created: true, threadId: threadId as string };
    });

/**
 * The same with a coding agent on the caller's computer: the session, its first turn and the link are written together or, when the
 * computer cannot take the call, not at all (a refusal after the first write throws, see `startHostTurn`).
 */
export const beginHostIssueWork = internalMutation
    .input({
        ...vHostRunner,
        another: v.boolean(),
        // An admin acting as the person: the computer is sent no account guidance with the prompt.
        impersonated: v.optional(v.boolean()),
        // The caller's verified active organization: the agent is started under its cap, and the thread is filed there.
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        plan: v.union(v.literal("free"), v.literal("premium")),
        repository: v.string().max(MAX_LENGTH.short),
        text: v.string().max(MAX_LENGTH.document),
        url: v.string().max(MAX_LENGTH.url),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.union(vStarted, v.object({ status: v.union(v.literal("folder_mismatch"), v.literal("not_allowed")) }), vUnavailable))
    .mutation(async ({ args, ctx }) => {
        const issue = requireStoredIssue(args.url);
        const existing = args.another ? undefined : await workChatOf(ctx, args.userId, issue.url);

        if (existing !== undefined) {
            return { created: false, threadId: existing };
        }

        const target = await checkHostTarget(ctx, args);

        if (target.status !== "ready") {
            return target;
        }

        const threadId = await startHostTurn(ctx, args, { plan: args.plan, project: target.project, text: args.text, worktree: args.worktree });

        await addIssueLinks(ctx, { createdBy: "owner", issues: [issue], startedWork: true, threadId: threadId as Id<"threads">, userId: args.userId });

        return { created: true, threadId };
    });

/**
 * "Work on this issue": a chat of yours with the issue as its first turn, linked to it. When a chat was opened for it already and is
 * still open, that one is named and nothing is made, so a double click cannot make two; `another` asks for a new one all the same. `confirmedBy` is the
 * account that asked: a start that waited (offline) and resumes under another sign-in creates nothing.
 */
export const startWorkOnIssue = authAction
    .use(rateLimit("chat/create"))
    .input({
        another: v.boolean(),
        confirmedBy: v.string().max(MAX_LENGTH.id),
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.short),
        /** The agent on one of the caller's computers that takes it; left out, the chat is a cloud chat. */
        runner: v.optional(v.object(vHostRunner)),
        /** The issue's page on the host, as the list of its chats is asked for. */
        url: v.string().max(MAX_LENGTH.url),
    })
    .output(
        v.union(
            v.object({ created: v.boolean(), status: v.literal("ok"), threadId: v.string() }),
            v.object({ status: v.union(v.literal("closed"), v.literal("folder_mismatch"), v.literal("guest"), v.literal("not_allowed")) }),
            vUnavailable,
            vIssueReadFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { another, confirmedBy, runner, url, ...ref } = args;
        const { userId } = ctx.user;

        if (confirmedBy !== userId) {
            throw new LunoraError("CONFLICT", "You were signed in to another account when you confirmed this. Nothing was started.");
        }

        const issue = requireIssue(url, ref);
        const existing = another ? null : await ctx.runQuery(internal.source_control.issue_work.workChatOnIssue, { url: issue.url, userId });

        if (existing !== null) {
            return { created: false, status: "ok" as const, threadId: existing };
        }

        if (runner !== undefined) {
            const flags = await ctx.runQuery(internal.auth.functions.getUserAuthFlagsQuery, { userId });

            if (flags.isAnonymous) {
                return { status: "guest" as const };
            }
        }

        const read = await readIssues(ctx, userId, ref.repository, async (issues, request, { requestNoun }) => {
            return { ...(await readIssueToWorkOn(issues, request, ref)), requestNoun };
        });

        if (read.status !== "ok") {
            ctx.log.event("source_control.start_work_on_issue", { status: read.status });

            return read;
        }

        const { comments, detail, requestNoun } = read;

        // The link leads to the issue that was read, not to one of the same name on another host.
        if (parseIssueLink(detail.url)?.hostOrigin !== issue.hostOrigin) {
            throw new LunoraError("BAD_REQUEST", "Not the page of that issue");
        }

        if (detail.state !== "open") {
            return { status: "closed" as const };
        }

        const evidence = issueEvidence(detail, comments);

        if (runner !== undefined) {
            try {
                const begun = await ctx.runMutation(internal.source_control.issue_work.beginHostIssueWork, {
                    ...runner,
                    another,
                    ...(ctx.user.impersonatedBy && { impersonated: true }),
                    organizationId: ctx.user.activeOrganization?.id,
                    plan: getUserTier({ plan: ctx.user.plan ?? null }) === "premium" ? "premium" : "free",
                    repository: ref.repository,
                    text: buildHostIssuePrompt(evidence, { requestNoun, worktree: runner.worktree }),
                    url: issue.url,
                    userId,
                });

                ctx.log.event("source_control.start_work_on_issue", { runner: "host", status: "status" in begun ? begun.status : "ok" });

                return "status" in begun ? begun : { ...begun, status: "ok" as const };
            } catch (error) {
                const reason = unavailableReason(error);

                if (reason === null) {
                    throw error;
                }

                ctx.log.event("source_control.start_work_on_issue", { reason, runner: "host", status: "unavailable" });

                return { reason, status: "unavailable" as const };
            }
        }

        const started = await ctx.runMutation(internal.source_control.issue_work.recordWorkOnIssue, {
            ...(await callerOf(ctx)),
            another,
            page: {
                text: issueEvidenceText(evidence),
                title: detail.title.slice(0, PAGE_CONTEXT_LIMITS.title),
                url: detail.url,
            },
            url: issue.url,
        });

        ctx.log.event("source_control.start_work_on_issue", { created: started.created, runner: "cloud", status: "ok" });

        return { ...started, status: "ok" as const };
    });

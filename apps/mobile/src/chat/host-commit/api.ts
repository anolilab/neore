/**
 * The calls of "commit and push a computer chat's files, then open the pull request" on the phone. The rules (which files, which refusal, which state) are
 * `@neore/client-runtime`'s `host-commit`, the web's too. Nothing here says a commit happened because a call was sent: only `readCommitStatus` does.
 */
import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { ChangedPathsMessage, CommitRefusal, HostCommitStatus, OpenedPullRequest } from "@neore/client-runtime";
import { changedPathsOf, refusalOf } from "@neore/client-runtime";

export type CommitClient = Pick<LunoraClient, "action" | "mutation" | "query">;

/** The server caps a page of messages at 20. */
const PAGE_SIZE = 20;

/** How far back the files are looked for: 25 pages are 500 messages. A chat longer than that says its older turns were not read. */
export const MAX_PAGES = 25;

/** Whether the server has the direct-commit rollout on for this account: the answer the web's own flag read agrees with (the phone's client cannot read remote flags). */
export const readDirectCommitFlag = async (client: CommitClient): Promise<boolean> => {
    const { enabled } = await client.action(api.acp.commit_flag.getDirectCommitFlag, {});

    return enabled;
};

export interface ChangedFiles {
    /** The turns before the pages that were read were not looked at. */
    olderUnread: boolean;
    paths: string[];
}

/**
 * The files the chat's turns changed, by the web's rule (`changedPathsOf`). Reads the chat's pages newest first, without their patches, and keeps nothing
 * of them: only the paths leave this function. A failed read throws.
 */
export const readChangedFiles = async (client: CommitClient, threadId: string): Promise<ChangedFiles> => {
    const pages: ChangedPathsMessage[][] = [];
    // eslint-disable-next-line unicorn/no-null -- the query takes null for its first page
    let cursor: string | null = null;
    let isOlderUnread = false;

    for (let read = 0; read < MAX_PAGES; read += 1) {
        // eslint-disable-next-line no-await-in-loop -- each page names the cursor of the next
        const answer: { continueCursor: string | null; isDone: boolean; page: ChangedPathsMessage[] } = await client.query(api.chat.functions.getThreadUIMessages, {
            paginationOpts: { cursor, numItems: PAGE_SIZE },
            threadId: threadId as Id<"threads">,
            withoutPatches: true,
        });

        // Each page is oldest first inside, and the pages come newest first: the older ones go in front.
        pages.unshift(answer.page);
        cursor = answer.continueCursor;
        isOlderUnread = !answer.isDone;

        if (answer.isDone) {
            break;
        }
    }

    return { olderUnread: isOlderUnread, paths: changedPathsOf(pages.flat()) };
};

export type StartOutcome = { callId: string; kind: "started" } | { kind: "refused"; reason?: CommitRefusal } | { kind: "unreachable" };

/**
 * Asks the computer to commit the named files and push. `started` means the call was queued, not that anything was committed: the status read tells that.
 * Never rejects. A refusal the backend raised is `refused`; a failure with no answer is `unreachable`.
 */
export const sendCommit = async (client: CommitClient, { message, paths, threadId }: { message: string; paths: string[]; threadId: string }): Promise<StartOutcome> => {
    try {
        // `onlineOnly`: a commit held for later would run on a reconnect, in a repository the person has since changed.
        const result = await client.mutation(api.acp.commit.commitAndPush, { message, paths, threadId: threadId as Id<"threads"> }, { onlineOnly: true });

        if (!result.sent || result.callId === undefined) {
            return { kind: "refused", ...result.reason !== undefined && { reason: result.reason } };
        }

        return { callId: result.callId, kind: "started" };
    } catch (error) {
        const refusal = refusalOf(error);

        return refusal === undefined ? { kind: "unreachable" } : { kind: "refused", ...refusal };
    }
};

/** How the commit stands, as the computer answered. */
export const readCommitStatus = async (client: CommitClient, { callId, threadId }: { callId: string; threadId: string }): Promise<HostCommitStatus> =>
    await client.query(api.acp.commit.getHostCommit, { callId, threadId: threadId as Id<"threads"> });

/** Why a stop was not queued: another is already open or the computer is busy (`refused`), the computer is no longer paired, or no answer came. */
export type StopProblem = "refused" | "unpaired" | "unreachable";

export type StopOutcome = "over" | "queued" | StopProblem;

/**
 * Asks the computer to stop a commit. `queued` means the stop was queued, not that anything stopped: the status read tells that. `over` is a commit that was
 * already over (its status read says so); the rest are a {@link StopProblem}.
 */
export const stopCommit = async (client: CommitClient, { callId, threadId }: { callId: string; threadId: string }): Promise<StopOutcome> => {
    try {
        const result = await client.mutation(api.acp.commit.cancelHostCommit, { callId, threadId: threadId as Id<"threads"> }, { onlineOnly: true });

        if (result.sent) {
            return "queued";
        }

        if (result.reason === "done") {
            return "over";
        }

        return result.reason === "unpaired" ? "unpaired" : "refused";
    } catch {
        return "unreachable";
    }
};

/** Opens the pull request from the backend, with the person's own sign-in on the host; the title and text never go to the computer. */
export const openPullRequest = async (
    client: CommitClient,
    { body, callId, threadId, title }: { body: string; callId: string; threadId: string; title: string },
): Promise<OpenedPullRequest> => await client.action(api.acp.commit.openCommitPullRequest, { body, callId, threadId: threadId as Id<"threads">, title });

/**
 * The one reply a dismissal of a host's thread posts. It is claimed in the person's findings row before it goes out
 * (`findings-internal.ts#claimThreadReply`), so a second request, another tab or another try never posts it twice. A claim whose answer
 * never came is not taken for a posted one: the thread is read first, and where that does not settle it, nothing is posted.
 */
import type { HostDriver } from "./driver";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";
import { findThreadOn } from "./thread-lookup";
import type { PullRequestRef, ThreadComment } from "./types";

/** How long a claim keeps others from posting: past the last moment its own request can still be on its way. */
export const REPLY_LEASE_MS = 3 * 60_000;
/** The last time after the claim a write may start. What a request takes, and the renewal of a token, fit between this and the lease. */
export const REPLY_POST_BY_MS = 60_000;
/** How far the host's clock may be behind ours. */
const CLOCK_SKEW_MS = 60_000;

/** A request that says whether a write went out, and starts none after `by`. */
export const watchedRequest =
    (request: HostRequest, by: number, onWrite: () => void): HostRequest =>
    async (path, options) => {
        // Every write counts: one that is not the reply only makes the thread be read before another try.
        if ((options?.method ?? "GET") !== "GET") {
            if (Date.now() >= by) {
                throw new HostApiError("Too late to post this reply", 0);
            }

            onWrite();
        }

        return await request(path, options);
    };

/** A text as it is compared with what the host gives back: hosts change line ends, blanks at the end, and what stands before a command. */
const normal = (text: string): string => text.replaceAll(/\s+/gu, " ").trim();

const isSameReply = (comment: ThreadComment, text: string): boolean => {
    const there = normal(comment.body);

    return comment.bodyTruncated === true ? there !== "" && normal(text).startsWith(there) : there === normal(text);
};

/**
 * Whether a reply that was sent after `at` is in the thread. `unclear` when the thread cannot be found or was not read to its end, when the
 * person wrote something else there since (that may be the reply, changed on the host), and when the same words are there but the host does
 * not say that they are the person's: a colleague can dismiss with them too.
 */
export const readReply = async (
    driver: HostDriver,
    request: HostRequest,
    ref: PullRequestRef,
    { at, text, threadId }: { at: number; text: string; threadId: string },
): Promise<"absent" | "posted" | "unclear"> => {
    const thread = await findThreadOn(driver, request, ref, threadId);

    if (thread === undefined) {
        return "unclear";
    }

    const since = thread.comments.filter((comment) => comment.createdAt >= at - CLOCK_SKEW_MS);

    const own = since.filter((comment) => comment.canEdit === true);

    if (own.some((comment) => isSameReply(comment, text))) {
        return "posted";
    }

    const isCut =
        ("commentsComplete" in thread && thread.commentsComplete === false) ||
        ("commentCount" in thread && thread.commentCount !== undefined && thread.commentCount > thread.comments.length);

    return isCut || own.length > 0 || since.some((comment) => isSameReply(comment, text)) ? "unclear" : "absent";
};

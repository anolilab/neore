/**
 * Develop mode, pull request actions: edit the title and description, request reviewers,
 * and open a revert of a merged pull request. Every procedure is an ACTION and every one is
 * something the user confirmed in the UI. A procedure refuses when the driver does not
 * declare the capability, before any token is read. A host refusal comes back as `rejected`
 * with the host's own reason; a write whose answer never arrived is `unconfirmed`.
 */
import { LunoraError, v } from "lunorash/server";

import { resolveGithubToken } from "../connectors/lib/github-token";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { requireCapability } from "./capability-gate";
import { DEVELOP_DRIVER } from "./develop-driver";
import { requireComparison, requireSameComparison } from "./files-read";
import { DESCRIPTION_CHANGED_REASON } from "./drivers/github";
import { HostApiError } from "./origin-fetch";
import { PULL_REQUEST_BODY_MAX_CHARS, PULL_REQUEST_TITLE_MAX_CHARS } from "./types";
import { vWriteFailed } from "./validators";
import { writeToHost } from "./write-host";

const vOk = v.object({ status: v.literal("ok") });

const vRef = {
    // GitHub numbers pull requests from 1: a fraction or zero is refused here, before a token is read or a host call is made.
    number: v.number().check((value) => Number.isSafeInteger(value) && value >= 1, { message: "A pull request number is a whole number from 1" }),
    repository: v.string().max(MAX_LENGTH.short),
};

/**
 * A title the host accepts is at most {@link PULL_REQUEST_TITLE_MAX_CHARS} characters once trimmed (it is sent trimmed), so a longer one is refused here,
 * before any token is read or host call is made. The untrimmed input is bounded too.
 */
const vTitle = v
    .string()
    .max(MAX_LENGTH.short)
    .check((value) => value.trim().length <= PULL_REQUEST_TITLE_MAX_CHARS, {
        message: `A title is at most ${String(PULL_REQUEST_TITLE_MAX_CHARS)} characters`,
    });
// GitHub's limit on a description; the host refuses a longer one, so the check is here too.
const vBody = v.string().max(PULL_REQUEST_BODY_MAX_CHARS);

const normalizeLineEndings = (text: string): string => text.replaceAll("\r\n", "\n");

/**
 * Whether a field the editor changed has been changed on the host since the editor read it. Each field is compared with the text the
 * editor started from (a title trimmed, as the host keeps it); a field they did not change is never compared. A description the host
 * cuts short is compared as cut: one that changed since the read is refused here, and one that still reads the same is left to the
 * driver, which refuses to write over a cut description.
 */
export const changedSinceRead = (
    original: { body?: string; title?: string },
    current: { body: string; bodyTruncated: boolean; title: string },
    edit: { body?: string; title?: string },
): boolean =>
    (edit.title !== undefined && original.title !== undefined && current.title.trim() !== original.title.trim()) ||
    (edit.body !== undefined && original.body !== undefined && normalizeLineEndings(current.body) !== normalizeLineEndings(original.body));

const vChanged = v.object({ status: v.literal("changed") });

// The comparison the editor saw. Optional so a tab opened before it was sent can still save: without it the edit is held to the
// text check alone (the accepted residual for an older client), with it a pushed or retargeted pull request is refused (409).
const vExpected = v.object({
    baseBranch: v.string().max(MAX_LENGTH.short),
    baseSha: v.string().min(1).max(MAX_LENGTH.short),
    headSha: v.string().max(MAX_LENGTH.short),
});

/**
 * Changes the title and/or description. A field left out keeps its value; an empty change is refused here. `original` is the text the
 * editor started from for each field they changed: the host's current text is read just before the write, and a field that differs is
 * answered with `changed` and nothing is written.
 */
export const editPullRequest = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        ...vRef,
        body: v.optional(vBody),
        expected: v.optional(vExpected),
        original: v.optional(v.object({ body: v.optional(vBody), title: v.optional(v.string().max(MAX_LENGTH.short)) })),
        title: v.optional(vTitle),
    })
    .output(v.union(vOk, vChanged, vWriteFailed))
    .action(async ({ args, ctx }) => {
        requireCapability("pullRequest.edit");

        if (args.title === undefined && args.body === undefined) {
            throw new LunoraError("BAD_REQUEST", "Nothing to change");
        }

        const title = args.title?.trim();

        // A title of only spaces would be sent as "": refused here, before the host is asked.
        if (title === "") {
            throw new LunoraError("BAD_REQUEST", "A title cannot be empty");
        }

        const token = await resolveGithubToken(ctx, ctx.user.userId);
        // Whether the mutation was about to be sent: a failure before that wrote nothing, so a 5xx from a read is a host error, not a possibly applied edit.
        let sent = false;
        const written = await writeToHost(DEVELOP_DRIVER, token, async (request) => {
            sent = false;

            // The comparison and the text the editor started from, read and checked together: true when the pull request has since moved on to a changed field.
            const checkNow = async (): Promise<{ body: string | undefined; changed: boolean }> => {
                if (args.original === undefined) {
                    if (args.expected !== undefined) {
                        await requireComparison(DEVELOP_DRIVER, request, args, args.expected);
                    }

                    return { body: undefined, changed: false };
                }

                const current = await DEVELOP_DRIVER.getPullRequest(request, args);

                // The comparison is held to the very response the text is checked against, so a retarget between two separate reads cannot slip through.
                if (args.expected !== undefined) {
                    requireSameComparison({ baseBranch: current.baseBranch, baseSha: current.baseSha ?? "", headSha: current.headSha }, args.expected);
                }

                return {
                    // The driver reads the description once more before it writes: held to the text seen here, it refuses a description changed in between.
                    body: args.body !== undefined && args.original.body !== undefined ? current.body : undefined,
                    changed: changedSinceRead(args.original, current, { body: args.body, title }),
                };
            };
            const first = await checkNow();

            if (first.changed) {
                return { changed: true };
            }

            try {
                // The driver calls this after its node lookup, right before the mutation: the comparison and the text are read once more there,
                // so only the mutation's own round trip is left open (the accepted residual).
                await DEVELOP_DRIVER.editPullRequest(request, args, { body: args.body, bodyAtRead: first.body, title }, async () => {
                    const latest = await checkNow();

                    if (latest.changed) {
                        throw new HostApiError("The pull request changed since it was read", 409, false, { detail: DESCRIPTION_CHANGED_REASON });
                    }

                    sent = true;
                });
            } catch (error) {
                if (error instanceof HostApiError && error.detail === DESCRIPTION_CHANGED_REASON) {
                    return { changed: true };
                }

                throw error;
            }

            return { changed: false };
        });
        const outcome = !sent && written.status === "unconfirmed" ? ({ status: "host_error" } as const) : written;
        const status = outcome.status === "ok" && outcome.changed ? "changed" : outcome.status;

        ctx.log.event("source_control.edit_pull_request", { status });

        if (outcome.status === "ok") {
            return { status: outcome.changed ? ("changed" as const) : ("ok" as const) };
        }

        return outcome;
    });

/** Adds reviewers by login; the ones already requested stay. The host checks that each login may review. */
export const requestReviewers = authAction
    .use(rateLimit("sourceControl/write"))
    // A ceiling for any host, so an oversized list is refused before it is processed; the handler applies the host's own limit.
    .input({ ...vRef, logins: v.array(v.string().max(MAX_LENGTH.short)).check((value) => value.length <= 100, { message: "Too many logins" }) })
    .output(v.union(vOk, vWriteFailed))
    .action(async ({ args, ctx }) => {
        requireCapability("reviewers.request");

        // Refused before the token is read, so an oversized list costs nothing. The limit is the driver's own.
        const maxReviewers = DEVELOP_DRIVER.view.limits.reviewers;

        if (args.logins.length === 0 || args.logins.length > maxReviewers) {
            throw new LunoraError("BAD_REQUEST", `Request between 1 and ${String(maxReviewers)} reviewers at a time`);
        }

        const badLogin = args.logins.find((login) => !DEVELOP_DRIVER.isReviewerLogin(login));

        if (badLogin !== undefined) {
            throw new LunoraError("BAD_REQUEST", `"${badLogin}" is not a valid login`);
        }

        const token = await resolveGithubToken(ctx, ctx.user.userId);
        const outcome = await writeToHost(DEVELOP_DRIVER, token, async (request) => {
            await DEVELOP_DRIVER.requestReviewers(request, args, args.logins);

            return {};
        });

        ctx.log.event("source_control.request_reviewers", { count: args.logins.length, status: outcome.status });

        return outcome;
    });

/** Opens a pull request that reverts a merged one. The new pull request is a separate change the person reviews and merges. */
export const revertPullRequest = authAction
    .use(rateLimit("sourceControl/write"))
    .input({ ...vRef, body: v.optional(vBody), title: v.optional(vTitle) })
    .output(v.union(v.object({ number: v.number(), repository: v.string(), status: v.literal("ok"), url: v.string() }), vWriteFailed))
    .action(async ({ args, ctx }) => {
        requireCapability("pullRequest.revert");

        // Sent trimmed, as an edit's title is; a title of only spaces is refused before the host is asked.
        const title = args.title?.trim();

        if (title === "") {
            throw new LunoraError("BAD_REQUEST", "A title cannot be empty");
        }

        const token = await resolveGithubToken(ctx, ctx.user.userId);
        const outcome = await writeToHost(
            DEVELOP_DRIVER,
            token,
            async (request) => await DEVELOP_DRIVER.revertPullRequest(request, args, { body: args.body, title }),
        );

        ctx.log.event("source_control.revert_pull_request", { status: outcome.status });

        return outcome;
    });

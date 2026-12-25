/**
 * Develop mode, checks and merge: the host calls that change a pull request's
 * state. Every procedure is an ACTION and every one is something the user just
 * confirmed in the UI: nothing here runs on its own. A procedure refuses when the
 * driver's capability report does not declare what it does (`unknown` is
 * unsupported), so a client that skips the UI's gating still cannot reach a host
 * call the driver never offered.
 *
 * A merge names the head commit the person looked at, so the host refuses it when
 * the branch moved since. The host's call names no base, so the base branch and commit
 * the person saw are checked against the host right before it. When the host's rules refuse a merge the answer is
 * `rejected` with the host's own reason. The token is used for the call and never
 * returned.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";

import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { isHostCapabilityAvailable } from "./capabilities";
import { requireCapability } from "./capability-gate";
import type { HostDriver } from "./driver";
import type { HostTokenOutcome } from "./host-token";
import { openHost } from "./open-host";
import { requireComparison } from "./files-read";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";
import { recordOwnMergedPullRequest } from "./pr-merged";
import { MERGE_TIME_PRECISION_MS } from "./pr-thread-links";
import { readFromHost } from "./read-host";
import { vFailed, vMergeMethod, vPullRequestStack, vWriteFailed } from "./validators";
import type { MergedPullRequest } from "./types";
import type { WriteOutcome } from "./write-host";
import { writeToHost } from "./write-host";

const vOk = v.object({ status: v.literal("ok") });

const vRef = {
    number: v.number(),
    repository: v.string().max(MAX_LENGTH.short),
};

/**
 * The comparison the reviewer confirmed against: the head commit and the base branch with its commit. A merge that waited (offline,
 * paused) is held to it, so a retarget with the same head is refused instead of merged into a branch nobody confirmed. A base commit
 * the host never named is empty here, and `requireComparison` refuses an empty one: it cannot hold a merge to a revision.
 */
const vExpected = v.object({
    baseBranch: v.string().max(MAX_LENGTH.short),
    baseSha: v.string().max(MAX_LENGTH.short),
    headSha: v.string().max(MAX_LENGTH.short),
});

/** What the host says of mergeability, and which merge methods and auto-merge the repository allows. */
export const getMergeStatus = authAction
    .use(rateLimit("sourceControl/read"))
    .input(vRef)
    .output(
        v.union(
            v.object({
                autoMergeAllowed: v.boolean(),
                autoMergeEnabled: v.boolean(),
                branchDeletion: v.union(v.literal("always"), v.literal("chosen"), v.literal("none"), v.literal("offered")),
                methods: v.array(vMergeMethod),
                stack: v.union(vPullRequestStack, v.literal("unreadable"), v.null()),
                state: v.union(
                    v.literal("behind"),
                    v.literal("blocked"),
                    v.literal("clean"),
                    v.literal("conflicting"),
                    v.literal("draft"),
                    v.literal("unknown"),
                    v.literal("unstable"),
                ),
                status: v.literal("ok"),
            }),
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        // The panel is useful with either: a host may offer auto-merge alone.
        if (!isHostCapabilityAvailable(driver.view.capabilities, "merge.now")) {
            requireCapability(driver, "merge.auto");
        }

        const token = await readToken();
        const outcome = await readFromHost(driver, token, (request) => driver.getMergeStatus(request, args));

        ctx.log.event("source_control.get_merge_status", { status: outcome.status });

        return outcome;
    });

/** Re-runs one check on its own (a single job where the host has jobs), not the workflow it belongs to. */
export const rerunCheck = authAction
    .use(rateLimit("sourceControl/write"))
    .input({ ...vRef, checkId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vOk, vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "checks.rerun");

        const token = await readToken();
        const outcome = await writeToHost(driver, token, async (request) => {
            await driver.rerunCheck(request, args, args.checkId);

            return {};
        });

        ctx.log.event("source_control.rerun_check", { status: outcome.status });

        return outcome;
    });

/** Whether the owner's merged-chat archiving is on. A failed lookup answers true (the host's time is then read), and is logged. */
const mergedArchiveOnOrUnknown = async (ctx: Pick<ActionCtx, "runQuery">, userId: string): Promise<boolean> => {
    try {
        return await ctx.runQuery(internal.source_control.pr_threads.mergedArchiveOn, { userId });
    } catch (error) {
        console.error("[source-control] could not read the merged-archive setting for a merge", error);

        return true;
    }
};

/** The host's merge time of a pull request that has merged, read once after the merge. Absent when the read fails. */
const hostMergedAt = async (driver: HostDriver, token: HostTokenOutcome, ref: { number: number; repository: string }): Promise<number | undefined> => {
    try {
        const outcome = await readFromHost(driver, token, async (request) => {
            const detail = await driver.getPullRequest(request, ref);

            return { mergedAt: detail.mergedAt, state: detail.state };
        });

        return outcome.status === "ok" && outcome.state === "merged" ? outcome.mergedAt : undefined;
    } catch (error) {
        // The merge already happened on the host: a failed timestamp read must not fail the merge or skip recording it.
        console.error("[source-control] could not read a merged pull request's merge time", error);

        return undefined;
    }
};

/**
 * Whether the host says the pull request is merged at exactly this head into the base branch the reviewer confirmed, and when (from the
 * same read, so the time is the one that confirmed it; `undefined` when the host named none). A read that fails answers no (`undefined`
 * for the whole answer): the caller keeps its refusal.
 */
const mergedAtHead = async (
    driver: HostDriver,
    token: HostTokenOutcome,
    ref: { deleteSourceBranch?: boolean; expected: { baseBranch: string }; headSha: string; number: number; repository: string },
): Promise<{ mergedAt: number | undefined; sourceBranch: "deleted" | "kept" | undefined } | undefined> => {
    try {
        const outcome = await readFromHost(driver, token, async (request) => {
            const detail = await driver.getPullRequest(request, ref);

            // Only the host's own "no such branch" says that it is gone; a read that fails leaves it unsaid.
            const sourceBranch =
                ref.deleteSourceBranch === true && detail.state === "merged"
                    ? await driver
                          .getBranchSha(request, ref.repository, detail.headBranch)
                          .then((sha) => (sha === undefined ? undefined : ("kept" as const)))
                          .catch((error: unknown) => (error instanceof HostApiError && error.status === 404 ? ("deleted" as const) : undefined))
                    : undefined;

            return {
                baseBranch: detail.baseBranch,
                headSha: detail.headSha,
                mergedAt: detail.mergedAt,
                sourceBranch,
                state: detail.state,
            };
        });

        // Merged into another branch (a retarget before the merge) is not the merge the reviewer confirmed.
        return outcome.status === "ok" && outcome.state === "merged" && outcome.headSha === ref.headSha && outcome.baseBranch === ref.expected.baseBranch
            ? { mergedAt: outcome.mergedAt, sourceBranch: outcome.sourceBranch }
            : undefined;
    } catch (error) {
        console.error("[source-control] could not tell whether a pull request was merged at its head", error);

        return undefined;
    }
};

/**
 * Merges now. The host's rules may refuse it: that is a `rejected` answer carrying the host's reason. Asked to delete the source branch,
 * the driver refuses before the merge for one that is protected, the default one or in another repository, whatever the page offered.
 */
export const mergePullRequest = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        ...vRef,
        commit: v.optional(v.object({ body: v.string().max(MAX_LENGTH.long), title: v.string().min(1).max(MAX_LENGTH.short) })),
        deleteSourceBranch: v.optional(v.boolean()),
        expected: vExpected,
        headSha: v.string().max(MAX_LENGTH.short),
        method: vMergeMethod,
    })
    .output(
        v.union(
            v.object({
                sha: v.union(v.string(), v.null()),
                sourceBranch: v.optional(v.union(v.literal("deleted"), v.literal("kept"))),
                status: v.literal("ok"),
            }),
            vWriteFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "merge.now");

        if (args.deleteSourceBranch !== undefined) {
            requireCapability(driver, "merge.deleteSourceBranch");
        }

        if (args.commit !== undefined) {
            requireCapability(driver, "merge.squashMessage");
        }

        const { commit, deleteSourceBranch, headSha, method } = args;
        const merge = { headSha, method, ...(commit !== undefined && { commit }), ...(deleteSourceBranch !== undefined && { deleteSourceBranch }) };
        const token = await readToken();
        // Taken before the merge is asked for, so it is never later than the host's merge time.
        const requestedAt = Date.now();
        // Whether the driver got as far as the merge call: only a failure from then on may have been taken by the host.
        let mergeSent = false;
        // Whether the comparison check refused the merge: a base that moved on may be this very head merged meanwhile.
        let comparisonRefused = false;
        const written = await writeToHost(driver, token, async (request) => {
            mergeSent = false;
            comparisonRefused = false;

            // The host's merge names only the head, so a retarget with the same head is caught by the comparison. The driver validates the
            // head and then runs this check immediately before the merge call, with no lookup in between, so one read is enough.
            // Still a read followed by a write.
            return await driver.mergePullRequest(request, args, merge, async () => {
                try {
                    await requireComparison(driver, request, args, args.expected);
                } catch (error) {
                    comparisonRefused = error instanceof HostApiError && error.status === 409;

                    throw error;
                }

                mergeSent = true;
            });
        });
        // A second tab that merged this head moved the base on, so the comparison refuses what the host has already done: when the host says
        // the pull request is merged at this head, that is the merge done (recorded below as any merge is), not a refusal. A read that fails
        // says nothing, so the refusal stands.
        const recovered = written.status === "rejected" && comparisonRefused ? await mergedAtHead(driver, token, args) : undefined;
        const reconciled = recovered !== undefined;
        // A server error from the comparison read comes before anything was sent: a plain host error, not a merge to go and check.
        let outcome: WriteOutcome<MergedPullRequest> = written;

        if (reconciled) {
            // That tab may not have asked for the branch to go: what became of it is said, never assumed.
            outcome = { sha: null, status: "ok", ...(recovered.sourceBranch !== undefined && { sourceBranch: recovered.sourceBranch }) };
        } else if (!mergeSent && written.status === "unconfirmed") {
            outcome = { status: "host_error" };
        }

        ctx.log.event("source_control.merge", { method: args.method, status: outcome.status });

        // An unconfirmed answer (the host may have merged, but its reply could not be read) is recorded only when a host read
        // confirms the merge: the read returns a merge time only for a merged pull request.
        const ref = { number: args.number, repository: args.repository };
        // The host's time is read only when it can change the outcome: an unconfirmed answer needs it to confirm the merge, and a
        // merge that can archive needs it to order against the opt-in. Otherwise the merge is recorded at the request time.
        // A failed settings lookup must not fail a merge the host already made: it reads the host's time, the conservative path.
        const archiveOn = outcome.status === "ok" ? await mergedArchiveOnOrUnknown(ctx, ctx.user.userId) : false;
        // A merge another tab made is recorded with the host's own time from the read that confirmed it, never the time of this request.
        const readsHostTime = !reconciled && (outcome.status === "unconfirmed" || (outcome.status === "ok" && archiveOn));
        const hostAt = readsHostTime ? await hostMergedAt(driver, token, ref) : recovered?.mergedAt;

        // A merge another tab made, whose time the host did not give, is not recorded: the next status read records it with the host's time.
        if ((outcome.status === "ok" && (!reconciled || hostAt !== undefined)) || (outcome.status === "unconfirmed" && hostAt !== undefined)) {
            // The host's time is whole seconds, so the merge lies in the second it names; the request time is precise and never
            // after the merge. The later of the two orders a merge this request completed against the owner's opt-in (a merge after
            // opt-in inside the same second still archives). A pull request that had merged clearly before this request (a retry of an
            // old merge) keeps its historical time, so it is judged as it was. The upper bound is the end of the host's second.
            const historical = hostAt !== undefined && hostAt + MERGE_TIME_PRECISION_MS <= requestedAt ? hostAt : undefined;
            // An unconfirmed answer, or a merge another tab made, is ordered by the host's second alone: it may have come before this request.
            const mergedAt = outcome.status === "unconfirmed" || reconciled ? hostAt : (historical ?? Math.max(hostAt ?? 0, requestedAt));
            // Without the host's time the merge may have come at any point from the request onward, so a link made after the request is
            // not counted as predating it. That leaves a link made in that window unarchived now; the next status read of the pull request
            // records the merge with the host's time and then counts it.
            const mergedBefore = hostAt === undefined ? requestedAt : hostAt + MERGE_TIME_PRECISION_MS;

            await recordOwnMergedPullRequest(ctx, ctx.user.userId, ref, mergedAt, mergedBefore, hostAt !== undefined);
        }

        return outcome;
    });

/** Why turning auto-merge on is refused for a stacked pull request: it would land the open ones below it unseen. Our own words. */
export const STACK_AUTO_MERGE_REASON = "Auto-merge is not available for a pull request in a stack. Merge the stack from this page instead.";

/** Turns auto-merge on (merge `headSha` with `method` once the host's rules are met) or off. Never on for a pull request in a stack. */
export const setAutoMerge = authAction
    .use(rateLimit("sourceControl/write"))
    // `expected` is optional in the input so a tab opened before the comparison was required can still turn auto-merge off; turning it on without one is refused below.
    .input({ ...vRef, enabled: v.boolean(), expected: v.optional(vExpected), headSha: v.string().max(MAX_LENGTH.short), method: vMergeMethod })
    .output(v.union(vOk, vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "merge.auto");

        const token = await readToken();
        const { expected } = args;
        let sent = false;
        const holdToComparison = async (request: HostRequest): Promise<void> => {
            // Only turning it on is held to a comparison, and a comparison nobody confirmed holds nothing: refused as a changed one is.
            if (expected === undefined) {
                throw new HostApiError("No comparison was confirmed", 409, false, {
                    detail: "No comparison was confirmed for this page. Reload it and try again.",
                });
            }

            await requireComparison(driver, request, args, expected);
        };
        const written = await writeToHost(driver, token, async (request) => {
            sent = false;

            // Turning it off only stops a merge, whatever the base is now: only turning it on is held to the comparison. The early check
            // refuses before any host lookup; the driver repeats it after its node lookup, right before the mutation, which checks only the head.
            if (args.enabled) {
                await holdToComparison(request);

                // A stacked pull request lands every open one below it: that is a merge the person confirms as a list, never by itself.
                if ((await driver.readStack?.(request, args)) != null) {
                    throw new HostApiError("A stacked pull request", 409, false, { detail: STACK_AUTO_MERGE_REASON });
                }
            }

            // The driver calls this after its node lookup, right before the mutation: a failure before it sent nothing, turning it off included.
            await driver.setAutoMerge(request, args, args.enabled, args.method, args.headSha, async () => {
                if (args.enabled) {
                    await holdToComparison(request);
                }

                sent = true;
            });

            return {};
        });
        const outcome = !sent && written.status === "unconfirmed" ? ({ status: "host_error" } as const) : written;

        ctx.log.event("source_control.set_auto_merge", { enabled: args.enabled, status: outcome.status });

        return outcome;
    });

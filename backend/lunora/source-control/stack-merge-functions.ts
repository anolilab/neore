/**
 * Merging a pull request of a stack from Develop: it lands every open pull request below it too, so the person confirms that list (each
 * pull request with its head commit) and the stack's base branch and commit, and `mergeStack` refuses unless the stack read immediately
 * before the host call is still exactly that (`stack-merge.ts#stackChange`). The host's call pins only the top head.
 *
 * The host merges a stack in the background: the answer is where it stands (`pending` with the host's id, `enqueued` in a merge queue,
 * `failed` with the host's reason, untrusted text), never "merged" before the host says so. `getStackMergeResult` reads it again, ONE
 * host read a call, only when the person's page asks (a few spaced reads, then a button): nothing here polls. An answer that never came
 * is `unconfirmed`, and is never repeated here. The host's rules always apply: nothing here can ask it to bypass them.
 *
 * Each pull request that merged is recorded on the chats linked to it, as a merge from the panel is, once a host read shows it merged at
 * the head the person confirmed.
 */
import { v } from "lunorash/server";

import type { ActionCtx } from "../_generated/server";

import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { requireCapability } from "./capability-gate";
import type { HostDriver } from "./driver";
import type { HostTokenOutcome } from "./host-token";
import { openHost } from "./open-host";
import { HostApiError } from "./origin-fetch";
import { recordOwnMergedPullRequest } from "./pr-merged";
import { MERGE_TIME_PRECISION_MS } from "./pr-thread-links";
import { readFromHost } from "./read-host";
import type { StackChange } from "./stack-merge";
import { STACK_MERGE_MAX, stackChange } from "./stack-merge";
import type { BackgroundMerge, ConfirmedHead } from "./types";
import { vBackgroundMergeOutcome, vFailed, vMergeMethod, vStackChange, vWriteFailed } from "./validators";
import { writeToHost } from "./write-host";

type BackgroundOutcome = { reason: string | null; status: "failed" } | { status: "enqueued" } | { status: "merged" } | { status: "pending"; uuid: string };

const outcomeOf = (background: BackgroundMerge): BackgroundOutcome => {
    switch (background.state) {
        case "enqueued": {
            return { status: "enqueued" };
        }
        case "failed": {
            return { reason: background.reason, status: "failed" };
        }
        case "merged": {
            return { status: "merged" };
        }
        default: {
            return { status: "pending", uuid: background.uuid };
        }
    }
};

/**
 * Records each confirmed pull request the host now says is merged at the head the person confirmed, with the host's own merge time. One
 * read each, all bounded by `STACK_MERGE_MAX`; a pull request whose read fails or names no time is left for the next status read of it to
 * record. Never throws: the merge has already happened on the host.
 */
const recordLanded = async (
    ctx: Pick<ActionCtx, "runMutation" | "scheduler">,
    driver: HostDriver,
    token: HostTokenOutcome,
    userId: string,
    repo: string,
    pullRequests: ConfirmedHead[],
) => {
    try {
        const outcome = await readFromHost(driver, token, async (request) => {
            return {
                merged: await Promise.all(
                    pullRequests.map(async (confirmed) => {
                        try {
                            const detail = await driver.getPullRequest(request, { number: confirmed.number, repository: repo });

                            return detail.state === "merged" && detail.headSha === confirmed.headSha && detail.mergedAt !== undefined
                                ? { mergedAt: detail.mergedAt, number: confirmed.number }
                                : undefined;
                        } catch (error) {
                            console.error("[source-control] could not read a pull request of a merged stack", error);

                            return undefined;
                        }
                    }),
                ),
            };
        });

        if (outcome.status !== "ok") {
            return;
        }

        for (const landed of outcome.merged) {
            if (landed !== undefined) {
                // The host's time is whole seconds: the merge lies in the second it names.
                await recordOwnMergedPullRequest(
                    ctx,
                    userId,
                    { number: landed.number, repository: repo },
                    landed.mergedAt,
                    landed.mergedAt + MERGE_TIME_PRECISION_MS,
                    true,
                );
            }
        }
    } catch (error) {
        console.error("[source-control] could not record a merged stack", error);
    }
};

/**
 * Merges a pull request of a stack and every open one below it, exactly as the person confirmed them. Refused (`stack_changed`, nothing
 * sent) when the stack read right before the host call differs in any way from what was confirmed. There is no way to ask the host to
 * skip its rules: `merge-async` is always sent with them applied (the driver fixes the body).
 */
export const mergeStack = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        expected: v.object({
            baseBranch: v.string().max(MAX_LENGTH.short),
            baseSha: v.string().max(MAX_LENGTH.short),
            pullRequests: v
                .array(v.object({ headSha: v.string().max(MAX_LENGTH.short), number: v.number() }))
                .check((list) => list.length > 0 && list.length <= STACK_MERGE_MAX, { message: "Name 1 to 20 pull requests" }),
            stackNumber: v.number(),
        }),
        method: vMergeMethod,
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.short),
    })
    .output(v.union(vBackgroundMergeOutcome, v.object({ change: vStackChange, status: v.literal("stack_changed") }), vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "merge.stack");

        const { mergeStack: merge, readStack } = driver;

        if (merge === undefined || readStack === undefined) {
            return { status: "host_error" as const };
        }

        const ref = { number: args.number, repository: args.repository };
        const top = args.expected.pullRequests.at(-1);

        // The pull request merged is the top of the confirmed list: the host's call pins its head.
        if (top?.number !== args.number) {
            return { change: "membership" as const, status: "stack_changed" as const };
        }

        const token = await readToken();
        let change: StackChange | undefined;
        // Whether the driver got as far as the host call: only a failure from then on may have been taken by the host.
        let sent = false;
        const written = await writeToHost(driver, token, async (request) => {
            change = undefined;
            sent = false;

            const background = await merge(request, ref, { headSha: top.headSha, method: args.method }, async () => {
                change = stackChange(await readStack(request, ref), args.number, args.expected);

                if (change !== undefined) {
                    throw new HostApiError("The stack is not the one that was confirmed", 409);
                }

                sent = true;
            });

            return { background };
        });

        ctx.log.event("source_control.merge_stack", {
            count: args.expected.pullRequests.length,
            method: args.method,
            status: written.status === "ok" ? written.background.state : written.status,
        });

        if (change !== undefined) {
            return { change, status: "stack_changed" as const };
        }

        if (written.status !== "ok") {
            return !sent && written.status === "unconfirmed" ? { status: "host_error" as const } : written;
        }

        const outcome = outcomeOf(written.background);

        if (outcome.status === "merged") {
            await recordLanded(ctx, driver, token, ctx.user.userId, args.repository, args.expected.pullRequests);
        }

        return outcome;
    });

/**
 * Where a stack merge `mergeStack` started stands now: ONE host read, asked for by the person's page. A merged answer records the
 * confirmed pull requests the host shows merged at their heads. A result the host no longer keeps (a day after its last change) is
 * `not_found`: the page then says to look on the host.
 */
export const getStackMergeResult = authAction
    .use(rateLimit("sourceControl/read"))
    .input({
        number: v.number(),
        pullRequests: v
            .array(v.object({ headSha: v.string().max(MAX_LENGTH.short), number: v.number() }))
            .check((list) => list.length > 0 && list.length <= STACK_MERGE_MAX, { message: "Name 1 to 20 pull requests" }),
        repository: v.string().max(MAX_LENGTH.short),
        uuid: v.string().max(MAX_LENGTH.short),
    })
    .output(v.union(vBackgroundMergeOutcome, vFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "merge.stack");

        const read = driver.readBackgroundMerge;

        if (read === undefined || args.pullRequests.at(-1)?.number !== args.number) {
            return { status: "host_error" as const };
        }

        const token = await readToken();
        const ref = { number: args.number, repository: args.repository };
        const result = await readFromHost(driver, token, async (request) => {
            return { background: await read(request, ref, args.uuid) };
        });

        ctx.log.event("source_control.stack_merge_result", { status: result.status === "ok" ? result.background.state : result.status });

        if (result.status !== "ok") {
            return result;
        }

        const outcome = outcomeOf(result.background);

        if (outcome.status === "merged") {
            await recordLanded(ctx, driver, token, ctx.user.userId, args.repository, args.pullRequests);
        }

        return outcome;
    });

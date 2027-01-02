/**
 * GDPR account deletion.
 *
 * On `@lunora/workflow` — durable over Cloudflare Workflows. Each deletion phase
 * is a `ctx.step.do(...)` checkpoint, which is what makes a partial failure
 * recoverable: a crash between "delete threads" and "delete files" resumes at
 * "delete files" instead of restarting a deletion that has already half applied.
 *
 * The scheduler shim this file briefly used could not do that, and a
 * partially-deleted account with no automatic recovery is the worst failure mode
 * in this codebase.
 *
 * Progress writes are NOT checkpointed — idempotent and cheap, and checkpointing
 * them would double the durable log for no benefit.
 *
 * Step names are stable identifiers in the durable log; renaming one makes
 * in-flight instances resume at the wrong place.
 */
import type { WorkflowConfig } from "@lunora/workflow";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import { omit } from "../../lib/collections";
import { gdprLogger } from "../../lib/logger";
import { ROOT_SHARD_KEY } from "../../lib/shard-context";
import { onUserShard } from "../../lib/workflow-shard";
import { stepDedupId } from "./dedup-id";
import { SWEEP_ROUTES_PER_STEP, SWEEP_STEP_MS, type SweepResume } from "../owner-sweep";
import {
    CHATS_LEFT_MESSAGE,
    DELETION_CONFIRMATION_CLAIM_TTL_MS,
    DELETION_CONFIRMATION_EMAIL_SCOPE,
    DELETION_STOPPED_MESSAGE,
    POSTHOG_FAILED_MESSAGE,
} from "../constants";

export interface DeletionParams {
    requestId: Id<"gdprRequests">;
    userEmail: string;
    userId: string;
    /** `userSettings.appLanguage` as it was when the deletion was requested: the settings are erased before the confirmation is mailed. Absent: English. */
    userLanguage?: string;
}

/** Rounds the erasure waits, one minute apart, for a live usage export to end before it forces the purge. */
const MAX_USAGE_PURGE_ROUNDS = 120;

/** Upper bound on batches per drained step — a guard against a row that never stops matching. */
const MAX_DRAIN_ROUNDS = 10_000;

/**
 * Pages of the walk over the person's chats one durable step takes, and the most steps. A chat takes at least three pages, so one step for the
 * whole walk could pass its time limit on a large account; a replay goes on from the last finished step. The steps leave room for the rest of
 * the erasure within a run's 1,024 (`MAX_HOST_ERASURE_STEPS`).
 */
const THREAD_WALK_PAGES_PER_STEP = 200;
const MAX_THREAD_WALK_STEPS = 550;

/** Steps of the last walk, which takes the few chats a run already under way made after the first one ended. */
const MAX_FINAL_THREAD_WALK_STEPS = 50;

/** Where the walk stands between two pages (`agent/users.ts#_deletePageForUserId`). */
interface ThreadWalk {
    /** A model request is still being sent for the chat the walk is at: nothing of it was deleted, and the walk is asked again after a wait. */
    held?: boolean;
    isDone: boolean;
    messagesCursor: string | null;
    streamsInProgress?: boolean;
    threadInProgress: Id<"threads"> | null;
    threadsCursor: string | null;
}

/**
 * Workflow steps the account's callback hosts and revocations may take, one batch of 100 of each per step: 10,000 of each. A step is
 * one of the run's 1,024 (the lowest limit, a Free plan's), and the rest of the erasure takes well under 200.
 */
const MAX_HOST_ERASURE_STEPS = 100;

/**
 * Workflow steps the leftover browser export pages may take, one batch of 300 objects each: 30,000 objects. Each batch is a step of
 * its own because its storage calls count against the Free plan's 50 subrequests; past the ceiling a successor run takes the rest.
 */
const MAX_BROWSER_PAGE_STEPS = 100;

/** Minute-long waits for in-flight pin writes before the erasure gives up (a lease runs out within one minute). */
const PIN_WRITE_WAIT_ROUNDS = 10;

/** Minute-long waits for a snapshot create that began before the marker (the create lease and its margin are two minutes in all). */
const SNAPSHOT_CREATE_WAIT_ROUNDS = 4;

/** Minute-long waits for a reply that was stopped in somebody else's chat to save its last words (it has two minutes for that). */
const STOPPED_REPLY_WAIT_ROUNDS = 5;

/** Scheduling the analytics retry is the only thing that finishes a failed erasure, so it gets a longer budget than a default step (30 s doubling, about an hour in total). */
const SCHEDULE_RETRY_STEP_CONFIG = { retries: { backoff: "exponential", delay: "30 seconds", limit: 7 } } as const;

/** What the workflow engine throws into the handler of a run an operator paused. */
const ENGINE_PAUSE = "Aborting engine: User called pause";

const eraseAccount: WorkflowConfig<DeletionParams, void>["handler"] = async (workflowContext): Promise<void> => {
    // Every step works on this user's rows, which live on their shard.
    const context = onUserShard(workflowContext, workflowContext.params.userId);
    const args = context.params;
    // Scoped to this INSTANCE: a fresh instance for the same request (a restart after a failure) must run
    // its sweeps and its open check again, not read the first instance's cached answers.
    const scope = `${args.requestId}:${context.event.instanceId}`;
    const steps = internal.gdpr.steps.residual_deletion_steps;

    /**
     * Run a batched `{ hasMore }` mutation to exhaustion inside ONE durable step.
     * Each call is its own transaction, keyed per round by `stepDedupId`. A retry
     * inside the same workflow instance takes the finished rounds from the cache
     * and continues from the round that failed; a fresh instance runs every round
     * again, which is safe because every batch step is idempotent.
     */
    const drain = async (name: string, run: (round: number) => Promise<unknown>): Promise<void> => {
        await context.step.do(name, async () => {
            for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
                const { hasMore } = (await run(round)) as { hasMore: boolean };

                if (!hasMore) {
                    return round + 1;
                }
            }

            throw new Error(`${name}: still had rows after ${String(MAX_DRAIN_ROUNDS)} batches`);
        });
    };

    /**
     * Waits, a minute a round, until a check answers that nothing is in flight any more. Each round is a durable step (`<check>-<round>`)
     * and each wait another (`<wait>-<round>`), so a replay reads the answers it already has. A check that answers no time, or anything
     * but one, means nothing is in flight; past `maxRounds` the erasure fails with `failure`.
     */
    const waitUntilClear = async (
        names: { check: string; wait: string },
        maxRounds: number,
        failure: string,
        run: (round: number) => Promise<unknown>,
    ): Promise<void> => {
        for (let round = 0; ; round += 1) {
            const { until } = (await context.step.do(`${names.check}-${String(round)}`, async () => await run(round))) as { until: number | null };

            if (typeof until !== "number") {
                return;
            }

            if (round >= maxRounds) {
                throw new Error(failure);
            }

            await context.step.sleep(`${names.wait}-${String(round)}`, "1 minute");
        }
    };

    // The successor is started by a step this run waits on, so the run ends only once the next one is accepted. Its id comes from
    // this instance's, so a retried step or a redelivered start finds the same instance instead of making a second.
    const continueInNewRun = async (): Promise<void> => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(context.event.instanceId));
        const suffix = [...new Uint8Array(digest).slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

        await context.step.do(
            "continue-erasure-in-new-run",
            async () =>
                await context.run(
                    internal.gdpr.workflow_actions.startDeletionWorkflow,
                    {
                        instanceId: `deletion-${String(args.requestId)}-${suffix}`.slice(0, 100),
                        requestId: args.requestId,
                        userEmail: args.userEmail,
                        ...(args.userLanguage !== undefined && { userLanguage: args.userLanguage }),
                        userId: args.userId,
                    },
                    { dedupId: stepDedupId(scope, "continue-erasure-in-new-run") },
                ),
        );
    };

    // A re-run may start over a `failed` request, never over one that already ended: a completed
    // request would be reopened, its erasure repeated and `deletion_completed` written twice. A
    // step, so a replay of this instance reads the first answer instead of writing again.
    const isOpen = await context.step.do(
        "open-deletion-request",
        async () =>
            await context.run(
                internal.gdpr.functions.updateRequestProgress,
                {
                    currentStep: "revoking_sessions",
                    fromStatus: ["pending", "processing", "failed"],
                    progress: 3,
                    requestId: args.requestId,
                    status: "processing",
                },
                { dedupId: stepDedupId(scope, "open-deletion-request") },
            ),
    );

    if (isOpen === false) {
        return;
    }

    await context.step.do(
        "revoke-user-sessions",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.revokeUserSessions,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "revoke-user-sessions") },
            ),
    );

    // External side effects first: the Telegram deregistration needs the bot
    // token that `delete-user-settings` removes, a sandbox can only be
    // killed while its session row still names it, and a connector grant can
    // only be revoked while `delete-user-connectors` has not removed its tokens.
    await context.step.do(
        "deregister-messenger-webhooks",
        async () =>
            await context.run(steps.deregisterMessengerWebhooks, { userId: args.userId }, { dedupId: stepDedupId(scope, "deregister-messenger-webhooks") }),
    );
    // Tasks go before anything they could write: a recurring task firing
    // between "delete threads" and a late task step would create a thread that
    // survives the erasure. `claimRound` also refuses once this request exists;
    // "delete-user-tasks" below stays as the sweep for a round already in flight.
    await drain(
        "stop-user-tasks",
        async (round) =>
            await context.run(internal.tasks.gdpr.deleteUserTasks, { userId: args.userId }, { dedupId: stepDedupId(scope, "stop-user-tasks", round) }),
    );
    // Eval runs start headless agent runs too — same reasoning, same pair of steps.
    await drain(
        "stop-user-evals",
        async (round) =>
            await context.run(internal.evals.gdpr.deleteUserEvals, { userId: args.userId }, { dedupId: stepDedupId(scope, "stop-user-evals", round) }),
    );
    // So do routines and messenger chats: a schedule, a webhook or a message from outside starts a run in a new chat.
    await drain(
        "stop-user-inbound-runs",
        async (round) =>
            await context.run(steps.stopUserInboundRuns, { userId: args.userId }, { dedupId: stepDedupId(scope, "stop-user-inbound-runs", round) }),
    );
    await context.step.do(
        "kill-user-sandboxes",
        async () => await context.run(steps.killUserSandboxes, { userId: args.userId }, { dedupId: stepDedupId(scope, "kill-user-sandboxes") }),
    );
    // Coding-agent runs: cancel and kill their sandboxes while the rows still name them.
    await context.step.do(
        "stop-user-coding-agents",
        async () =>
            await context.run(
                internal.coding_agents.gdpr.stopUserCodingAgentRuns,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "stop-user-coding-agents") },
            ),
    );
    // Connector grants: revoked at the provider while the tokens still exist.
    await context.step.do(
        "revoke-connector-grants",
        async () => await context.run(steps.revokeUserConnectorGrants, { userId: args.userId }, { dedupId: stepDedupId(scope, "revoke-connector-grants") }),
    );
    // Pro: cancelled at Creem and its payment rows deleted, on `__root__` where
    // they live — `workflowContext.run`, since `context` pins the user's shard.
    await context.step.do(
        "cancel-user-billing",
        async () =>
            await workflowContext.run(
                internal.billing.gdpr.cancelBilling,
                { erase: true, referenceId: args.userId },
                { dedupId: stepDedupId(scope, "cancel-user-billing"), shardKey: ROOT_SHARD_KEY },
            ),
    );

    // --- Phase 1: Delete thread-dependent data BEFORE threads are removed ---

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_thread_metadata",
        progress: 6,
        requestId: args.requestId,
    });

    // The account is marked as erasing before its pins are touched: a pin write it starts after this is refused (`lib/account-moves.ts`).
    await context.step.do(
        "begin-account-erasure",
        async () =>
            await context.run(
                internal.lib.account_moves.beginAccountMoveFor,
                { kind: "erasing", userId: args.userId },
                { dedupId: stepDedupId(scope, "begin-account-erasure") },
            ),
    );

    // The account's own shard refuses its pin writes in their transaction from here on (`lib/account-moves.ts`).
    await context.step.do(
        "fence-own-pin-writes",
        async () =>
            await context.run(internal.lib.account_moves.fencePinsOnShardFor, { userId: args.userId }, { dedupId: stepDedupId(scope, "fence-own-pin-writes") }),
    );

    // A pin write that renewed its lease before the marker may still be in flight. Its lease runs out within a minute, so the sweeps
    // below start only once none is in flight: a write that commits after a sweep would otherwise keep its pins.
    await waitUntilClear(
        { check: "pin-writes-in-flight", wait: "pin-writes-wait" },
        PIN_WRITE_WAIT_ROUNDS,
        "pin-writes-in-flight: pin writes were still in flight after the wait",
        async (round) =>
            await context.run(internal.lib.account_moves.eraseWaitFor, { userId: args.userId }, { dedupId: stepDedupId(scope, "pin-writes-in-flight", round) }),
    );

    // One pass over every page of owner shards. Each durable step covers up to `SWEEP_ROUTES_PER_STEP` routes, swept by repeated
    // budgeted actions (`erasePinsOnOwnerShards`, one page each), so the step count stays under the workflow's cap and no step result
    // carries more owners than one group holds. Returns the owners of all groups.
    const sweepOwnerShards = async (label: string): Promise<string[]> => {
        const owners: string[] = [];
        let cursor: string | null = null;
        let resume: SweepResume | null = null;
        let hasMore = true;
        let group = 0;

        while (hasMore) {
            const groupLabel = `${label}-${String(group)}`;
            const result = (await context.step.do(groupLabel, async () => {
                const groupOwners: string[] = [];
                const startedAt = Date.now();
                let groupCursor: string | null = cursor;
                let groupResume: SweepResume | null = resume;
                let groupHasMore = true;
                let routes = 0;
                let round = 0;

                // A group ends when it has covered its routes, or its time, whichever comes first: it then returns the cursor and resume
                // point it stopped at, and the next group carries on from there.
                while (groupHasMore && routes < SWEEP_ROUTES_PER_STEP && Date.now() - startedAt < SWEEP_STEP_MS) {
                    const page = (await context.run(
                        internal.gdpr.steps.erasePinsOnOwnerShards,
                        { cursor: groupCursor, resume: groupResume, userId: args.userId },
                        { dedupId: stepDedupId(scope, groupLabel, round) },
                    )) as { cursor: string | null; hasMore: boolean; owners: string[]; resume: SweepResume | null; routes: number };

                    groupOwners.push(...page.owners);
                    routes += page.routes;
                    groupCursor = page.cursor;
                    groupResume = page.resume ?? null;
                    groupHasMore = page.hasMore;
                    round += 1;
                }

                return { cursor: groupCursor, hasMore: groupHasMore, owners: [...new Set(groupOwners)], resume: groupResume };
            })) as Partial<{ cursor: string | null; hasMore: boolean; owners: string[]; resume: SweepResume | null }> | null | undefined;

            // A group a previous build cached has no `resume`: it is read as none, so the next action is passed `null`, never `undefined`.
            owners.push(...(result?.owners ?? []));
            cursor = result?.cursor ?? null;
            resume = result?.resume ?? null;
            hasMore = result?.hasMore === true;
            group += 1;
        }

        return owners;
    };

    // The pins this user made on other owners' threads are removed from those owners' shards first: their routes are the only way to find them.
    const firstOwners = await sweepOwnerShards("erase-pins-on-owner-shards");

    // A collaborator's saved send claims sit on the chat owners' shards, out of reach of the delete of the user's own rows
    // (`chat/start-claim.ts`). They are swept now and again after the grace below, which the pins wait for too: a send admitted just
    // before the erasure marker and saved after this read is found by the second sweep, and no wait is added.
    await drain(
        "erase-start-claims-on-owner-shards",
        async (round) =>
            await context.run(
                internal.gdpr.steps.eraseStartClaimsOnOwnerShards,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "erase-start-claims-on-owner-shards", round) },
            ),
    );

    // Owner shards named by a route are fenced before their sweep. A pin write on a fenced shard is refused in its own transaction, and a
    // write that committed before its fence is swept. So a pin on a known owner shard cannot outlive the erasure. The grace sweep still
    // runs: it picks up a pin on a shard whose route was written after the first route read. That gap has no fence, so it stays a timing
    // assumption (not a guarantee).
    await context.step.sleep("erase-pins-grace", "2 minutes");

    // The owed restores of refused writes become routes before the second sweep: the cron pass may not have run them yet, and a pin their
    // route leads to must be found here. Each is written before the sweep fences its owner shard, so the sweep reads it.
    await drain(
        "materialize-pending-pin-routes",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.materializePendingPinRoutes,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "materialize-pending-pin-routes", round) },
            ),
    );

    const secondOwners = await sweepOwnerShards("erase-pins-on-owner-shards-again");

    await drain(
        "erase-start-claims-on-owner-shards-again",
        async (round) =>
            await context.run(
                internal.gdpr.steps.eraseStartClaimsOnOwnerShards,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "erase-start-claims-on-owner-shards-again", round) },
            ),
    );

    // The owner shards are lifted now, from every owner both passes fenced, and before the routes go: the owners live only in those
    // routes, so a fresh instance that restarts after the drain could not find them. Once lifted, a pin write of the account is still
    // refused, because the erasing marker stays live until the erasure ends and every write checks it before its insert
    // (`lib/account-moves.ts`). Batches keep each call's input small.
    const owners = [...new Set([...firstOwners, ...secondOwners])];
    // Each owner is one shard call, so a batch stays within the action's call budget (`SWEEP_CALL_BUDGET`).
    const releaseBatch = 30;

    for (let batch = 0; batch * releaseBatch < owners.length; batch += 1) {
        await context.step.do(
            `release-pin-fences-${String(batch)}`,
            async () =>
                await context.run(
                    internal.gdpr.steps.releasePinFences,
                    { owners: owners.slice(batch * releaseBatch, (batch + 1) * releaseBatch), userId: args.userId },
                    { dedupId: stepDedupId(scope, "release-pin-fences", batch) },
                ),
        );
    }

    await context.step.do(
        "delete-user-thread-metadata",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserThreadMetadata,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "delete-user-thread-metadata") },
            ),
    );

    // What they wrote in other people's chats stays there, without them (`agent/deleted-authors.ts`). Their access is gone, so nothing new is
    // written; a reply that still runs there is stopped, and what it settles is taken by the last pass.
    // Answers whether a shard was left for later, because a reply that was just stopped there still saves its last words.
    const pseudonymiseAuthor = async (name: string): Promise<boolean> =>
        (await context.step.do(name, async () => {
            let cursor: string | null = null;
            let isAnySettling = false;

            for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
                const result = (await context.run(
                    internal.agent.deleted_authors.pseudonymiseAuthorOnOwnerShards,
                    { cursor, userId: args.userId },
                    { dedupId: stepDedupId(scope, name, round) },
                )) as { cursor: string | null; hasMore: boolean; isSettling: boolean };

                isAnySettling ||= result.isSettling;

                if (!result.hasMore) {
                    return isAnySettling;
                }

                ({ cursor } = result);
            }

            throw new Error(`${name}: still had chats after ${String(MAX_DRAIN_ROUNDS)} batches`);
        })) === true;

    await pseudonymiseAuthor("pseudonymise-chat-author");
    // The user's pins and tags, one batch per round, before the threads they sit on go.
    await drain(
        "delete-user-pins-and-tags",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserPinsAndTags,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-pins-and-tags", round) },
            ),
    );

    // The user's snapshot links (owned or made) and the bodies behind them, one batch per round.
    await drain(
        "delete-user-snapshots",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSnapshots,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-snapshots", round) },
            ),
    );

    // The routes go only after the owner-shard sweep above, one batch per step, until none is left.
    await drain(
        "delete-user-shared-pin-routes",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSharedPinRoutes,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-shared-pin-routes", round) },
            ),
    );

    await drain(
        "delete-user-follow-rows",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserFollowRows,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-follow-rows", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_thread_cascade",
        progress: 10,
        requestId: args.requestId,
    });

    // A cursor over the user's threads, passed back each round. A retry inside
    // the same workflow instance takes the finished rounds from the cache (their
    // `stepDedupId` is per round) and continues from the round that failed; a
    // fresh instance walks every round again, which is safe: every round only deletes.
    const eraseThreadCascade = async (name: string) =>
        await context.step.do(name, async () => {
            let cursor: string | null = null;

            for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
                const result = (await context.run(
                    internal.gdpr.steps.deletion_steps.deleteUserThreadCascade,
                    { cursor, userId: args.userId },
                    { dedupId: stepDedupId(scope, name, round) },
                )) as {
                    cursor: string | null;
                    hasMore: boolean;
                };

                if (!result.hasMore) {
                    return round + 1;
                }

                ({ cursor } = result);
            }

            throw new Error(`${name}: still had rows after ${String(MAX_DRAIN_ROUNDS)} batches`);
        });

    await eraseThreadCascade("delete-user-thread-cascade");

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_documents",
        progress: 14,
        requestId: args.requestId,
    });

    await drain(
        "delete-user-documents",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserDocuments,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-documents", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_presentations",
        progress: 18,
        requestId: args.requestId,
    });

    await drain(
        "delete-user-presentations",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserPresentations,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-presentations", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_persistent_streams",
        progress: 22,
        requestId: args.requestId,
    });

    await drain(
        "delete-user-persistent-streams",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserPersistentStreams,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-persistent-streams", round) },
            ),
    );

    await drain(
        "delete-user-sub-agent-runs",
        async (round) =>
            await context.run(steps.deleteUserSubAgentRuns, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-sub-agent-runs", round) }),
    );

    // --- Phase 2: Delete threads, messages, and streams ---

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_messages",
        progress: 25,
        requestId: args.requestId,
    });

    // Driven here to its end, not left to a chain of jobs: the word that the erasure is complete needs the chats gone. A walk that keeps
    // failing does not hold back what else is erased; it fails the request before that word is given.
    let walkFailure: unknown;
    const walkThreads = async (name: string, step: number, from: ThreadWalk): Promise<ThreadWalk> =>
        await context.step.do(`${name}-${String(step)}`, async () => {
            let at: ThreadWalk = omit(from, ["held"]);

            for (let page = 0; page < THREAD_WALK_PAGES_PER_STEP && !at.isDone && at.held !== true; page += 1) {
                at = (await context.run(
                    internal.agent.users._deletePageForUserId,
                    { ...omit(at, ["held", "isDone"]), userId: args.userId },
                    { dedupId: stepDedupId(scope, name, step * THREAD_WALK_PAGES_PER_STEP + page) },
                )) as ThreadWalk;
            }

            return at;
        });
    // Each walk starts from the first chat left, so the last one says whether any is.
    const eraseThreads = async (name: string, maxSteps: number): Promise<void> => {
        let walk: ThreadWalk = { isDone: false, messagesCursor: null, threadInProgress: null, threadsCursor: null };

        try {
            for (let step = 0; step < maxSteps && !walk.isDone; step += 1) {
                walk = await walkThreads(name, step, walk);

                // A chat's model request is still being sent. The chat is marked, so none begins after it: the wait ends when its claim lapses.
                if (walk.held === true) {
                    await context.step.sleep(`${name}-wait-${String(step)}`, "1 minute");
                }
            }

            if (!walk.isDone) {
                throw new Error(`${name}: still had chats after ${String(maxSteps)} steps`);
            }

            walkFailure = undefined;
        } catch (error) {
            walkFailure = error;
        }
    };

    await eraseThreads("delete-user-threads", MAX_THREAD_WALK_STEPS);

    // --- Phase 3: Delete remaining user-owned data ---

    // After the threads are gone: a compaction that finished after the per-thread erase is swept here.
    await drain(
        "delete-user-thread-summaries",
        async (round) =>
            await context.run(steps.deleteUserThreadSummaries, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-thread-summaries", round) }),
    );

    await drain(
        "delete-user-grant-revisions",
        async (round) =>
            await context.run(steps.deleteUserGrantRevisions, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-grant-revisions", round) }),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_memories",
        progress: 40,
        requestId: args.requestId,
    });

    await drain(
        "delete-user-memories",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserMemories,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-memories", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_knowledge",
        progress: 42,
        requestId: args.requestId,
    });

    // The cleanup records are walked by a cursor carried from round to round: one whose vector could not be erased is kept.
    let cleanupCursor: string | null | undefined;

    await drain("delete-user-memory-reflection", async (round) => {
        const result = (await context.run(
            internal.memory.gdpr.deleteUserMemoryReflectionData,
            { cleanupCursor, userId: args.userId },
            { dedupId: stepDedupId(scope, "delete-user-memory-reflection", round) },
        )) as { cleanupCursor: string | null; hasMore: boolean };

        ({ cleanupCursor } = result);

        return result;
    });
    await drain(
        "delete-user-knowledge",
        async (round) => await context.run(steps.deleteUserKnowledge, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-knowledge", round) }),
    );
    // After memories and knowledge: sweeps whatever embeddings they did not name.
    await drain(
        "delete-user-embeddings",
        async (round) =>
            await context.run(steps.deleteUserEmbeddings, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-embeddings", round) }),
    );
    await drain(
        "delete-user-streaming-messages",
        async (round) =>
            await context.run(
                steps.deleteUserStreamingMessages,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-streaming-messages", round) },
            ),
    );
    // Before the grants (`delete-user-integrations`): a project's chat files count only while the owner holds a grant for them.
    await drain(
        "release-user-project-images",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserProjectImages,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "release-user-project-images", round) },
            ),
    );
    await drain(
        "delete-user-integrations",
        async (round) =>
            await context.run(steps.deleteUserIntegrations, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-integrations", round) }),
    );
    await drain(
        "delete-user-tasks",
        async (round) =>
            await context.run(internal.tasks.gdpr.deleteUserTasks, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-tasks", round) }),
    );
    await drain(
        "delete-user-evals",
        async (round) =>
            await context.run(internal.evals.gdpr.deleteUserEvals, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-evals", round) }),
    );
    await drain(
        "delete-user-coding-agent-runs",
        async (round) =>
            await context.run(
                internal.coding_agents.gdpr.deleteUserCodingAgentRuns,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-coding-agent-runs", round) },
            ),
    );
    await drain(
        "delete-user-notifications",
        async (round) =>
            await context.run(
                internal.notifications.gdpr.deleteUserNotifications,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-notifications", round) },
            ),
    );
    await drain(
        "delete-user-run-webhooks",
        async (round) =>
            await context.run(
                internal.run_webhooks.gdpr.deleteUserRunWebhooks,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-run-webhooks", round) },
            ),
    );
    await drain(
        "delete-user-mcp-events",
        async (round) =>
            await context.run(
                internal.public_api.gdpr.deleteUserMcpEvents,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-mcp-events", round) },
            ),
    );
    await drain(
        "delete-user-pages",
        async (round) =>
            await context.run(internal.pages.gdpr.deleteUserPages, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-pages", round) }),
    );
    // What they wrote on other people's pages, on those owners' shards: after their grants went, so nothing new lands behind it.
    await drain(
        "erase-page-traces-on-owner-shards",
        async (round) =>
            await context.run(
                internal.pages.gdpr.erasePageTracesOnOwnerShards,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "erase-page-traces-on-owner-shards", round) },
            ),
    );
    await drain(
        "delete-user-devices",
        async (round) =>
            await context.run(internal.devices.gdpr.deleteUserDevices, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-devices", round) }),
    );
    // What they typed and never sent (`drafts/`).
    await drain(
        "delete-user-drafts",
        async (round) =>
            await context.run(internal.drafts.gdpr.deleteUserDrafts, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-drafts", round) }),
    );
    // What the coding agents on their computers used. A computer that still posts writes nothing once the deletion has begun (`agent-usage/ingest.ts`).
    await drain(
        "delete-user-agent-usage",
        async (round) =>
            await context.run(
                internal.agent_usage.gdpr.deleteUserAgentUsage,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-agent-usage", round) },
            ),
    );
    // The gateway's own rows for the user (their tokens, reservations, usage, jobs and cached replies) go in pages, each its own retried
    // step, until the gateway says it is complete; the ledger rows that name those tokens go with the sessions below.
    await drain(
        "delete-user-gateway-rows",
        async (round) =>
            await context.run(
                internal.gdpr.gateway_erasure.eraseUserGatewayPage,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-gateway-rows", round) },
            ),
    );
    await drain(
        "delete-user-acp-sessions",
        async (round) =>
            await context.run(
                internal.acp.gdpr.deleteUserAcpSessions,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-acp-sessions", round) },
            ),
    );
    await drain(
        "delete-user-review-drafts",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserReviewDrafts,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-review-drafts", round) },
            ),
    );
    await drain(
        "delete-user-pull-request-threads",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserPullRequestThreads,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-pull-request-threads", round) },
            ),
    );
    await drain(
        "delete-user-thread-issue-links",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserIssueLinks,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-thread-issue-links", round) },
            ),
    );
    await drain(
        "delete-user-pull-request-guides",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserGuides,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-pull-request-guides", round) },
            ),
    );
    // Its own dispatch id per batch: a replay skips the finished steps' callbacks, so the body's positional ids
    // drift and a call could be answered with an earlier call's cached result, leaving the rows in place.
    await drain(
        "delete-user-watched-repositories",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserWatchedRepositories,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-watched-repositories", round) },
            ),
    );
    await drain(
        "delete-source-control-connections",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserHostConnections,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-source-control-connections", round) },
            ),
    );
    await drain(
        "delete-viewed-marks",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserViewedMarks,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-viewed-marks", round) },
            ),
    );
    await drain(
        "delete-pull-request-findings",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserFindings,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-pull-request-findings", round) },
            ),
    );
    await drain(
        "delete-review-queue-skips",
        async (round) =>
            await context.run(
                internal.source_control.gdpr.deleteUserQueueSkips,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-review-queue-skips", round) },
            ),
    );
    await drain(
        "anonymise-gateway-usage-deductions",
        async (round) =>
            await context.run(
                steps.anonymiseGatewayUsageDeductions,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "anonymise-gateway-usage-deductions", round) },
            ),
    );
    await drain(
        "delete-user-browser-data",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserBrowserData,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-browser-data", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_skills",
        progress: 45,
        requestId: args.requestId,
    });

    await context.step.do(
        "delete-user-skills",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSkills,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "delete-user-skills") },
            ),
    );

    await drain(
        "delete-user-skill-history",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSkillHistory,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-skill-history", round) },
            ),
    );

    await drain(
        "delete-user-plugins",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserPlugins,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-plugins", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_connectors",
        progress: 50,
        requestId: args.requestId,
    });

    await context.step.do(
        "delete-user-connectors",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserConnectors,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "delete-user-connectors") },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_import_jobs",
        progress: 55,
        requestId: args.requestId,
    });

    await drain(
        "delete-user-import-jobs",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserImportJobs,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-import-jobs", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_files",
        progress: 60,
        requestId: args.requestId,
    });

    await drain(
        "delete-user-files",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserFiles,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-files", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_projects",
        progress: 65,
        requestId: args.requestId,
    });

    // Before the projects: it finds project-scoped rows through them.
    await drain(
        "delete-user-workflow-data",
        async (round) =>
            await context.run(steps.deleteUserWorkflowData, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-workflow-data", round) }),
    );

    await drain(
        "delete-user-projects",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserProjects,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-projects", round) },
            ),
    );

    // The team notes of the projects they owned (their projects are gone), their grants, and what they wrote in other people's projects:
    // an accepted note keeps its text without them, a suggestion goes (`project-notes/gdpr.ts`).
    await drain(
        "delete-user-project-notes",
        async (round) =>
            await context.run(
                internal.project_notes.gdpr.deleteUserProjectNotes,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-project-notes", round) },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_prompts",
        progress: 72,
        requestId: args.requestId,
    });

    await context.step.do(
        "delete-user-prompts",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserPrompts,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "delete-user-prompts") },
            ),
    );

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_settings",
        progress: 80,
        requestId: args.requestId,
    });

    // The usage rows and export tables are erased in batches. The run scan carries its position from one batch to the next.
    // Each erasure starts its run scan afresh (`undefined`); a null cursor between its batches means the scan has finished.
    const eraseUsage = async (name: string): Promise<void> => {
        let runCursor: string | null | undefined;

        await drain(name, async (round) => {
            const result = (await context.run(
                steps.deleteUserUsageDaily,
                { runCursor, userId: args.userId },
                { dedupId: stepDedupId(scope, name, round) },
            )) as { hasMore: boolean; runCursor?: string | null };

            runCursor = result.runCursor ?? null;

            return result;
        });
    };

    await eraseUsage("delete-user-usage-daily");

    // The stored usage JSON is deleted before the erasure is done. The scan of the keyed runs continues from the cursor each call
    // returns; a run whose export is still live keeps its record, and once a full pass finds one, the workflow waits a minute and
    // scans again. After the wait's bound the purge is forced, so erasure finishes while a long export is still live.
    let waits = 0;
    let cursor: string | null = null;
    let waiting = false;

    for (let round = 0; ; round += 1) {
        const force = waits >= MAX_USAGE_PURGE_ROUNDS;

        const result = (await context.step.do(
            `purge-user-usage-files-${String(round)}`,
            async () =>
                await context.run(
                    steps.purgeUserUsageFiles,
                    { cursor, force, userId: args.userId },
                    { dedupId: stepDedupId(scope, "purge-user-usage-files", round) },
                ),
        )) as { cursor?: string | null; waiting: boolean };

        waiting ||= result.waiting;

        if (typeof result.cursor === "string") {
            cursor = result.cursor;
            continue;
        }

        if (!waiting || force) {
            break;
        }

        cursor = null;
        waiting = false;
        waits += 1;
        await context.step.sleep(`usage-exports-live-${String(round)}`, "1 minute");
    }

    // Writes made while the export was live are removed as well.
    await eraseUsage("delete-user-usage-daily-after-purge");

    // Browser pages an export run stored and never cleaned up, killed before its ending (`browser/export-pages.ts`): a bounded batch a
    // step, so a long list of leftovers does not hold the erasure up in one invocation.
    // Each batch lists and deletes up to 300 objects, many storage subrequests, so a batch is a step of its own (a drain would put them all
    // in one step) and, past the ceiling, a successor run finishes the rest. Only one of the two loops can start a successor.
    for (let round = 0; ; round += 1) {
        if (round >= MAX_BROWSER_PAGE_STEPS) {
            await continueInNewRun();

            return;
        }

        const { hasMore } = (await context.step.do(
            `delete-user-browser-export-pages-${String(round)}`,
            async () =>
                await context.run(
                    internal.browser.gdpr.deleteUserBrowserExportPages,
                    { userId: args.userId },
                    { dedupId: stepDedupId(scope, "delete-user-browser-export-pages", round) },
                ),
        )) as { hasMore: boolean };

        if (!hasMore) {
            break;
        }
    }

    await context.step.do(
        "delete-user-settings",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSettings,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "delete-user-settings") },
            ),
    );

    // The erasing marker set earlier refuses a new approval, so this ends. One workflow step per batch, not one long drain: a failed
    // batch is retried alone, and the rows an earlier batch erased stay erased. Past the step ceiling this run starts a successor for
    // the rest of the erasure and ends: the auth records are deleted only once every host row is gone, by the run that finishes it.
    for (let round = 0; ; round += 1) {
        if (round >= MAX_HOST_ERASURE_STEPS) {
            await continueInNewRun();

            return;
        }

        const name = `delete-user-event-webhook-hosts-${String(round)}`;
        const { hasMore } = (await context.step.do(
            name,
            async () =>
                await context.run(
                    internal.gdpr.steps.deletion_steps.deleteUserEventWebhookHosts,
                    { userId: args.userId },
                    { dedupId: stepDedupId(scope, "delete-user-event-webhook-hosts", round) },
                ),
        )) as { hasMore: boolean };

        if (!hasMore) {
            break;
        }
    }

    // --- Phase 4: Delete auth records (must be last) ---

    await context.run(internal.gdpr.functions.updateRequestProgress, {
        currentStep: "deleting_auth",
        progress: 90,
        requestId: args.requestId,
    });

    await context.step.do(
        "delete-auth-records",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteAuthRecords,
                {
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "delete-auth-records") },
            ),
    );

    // A run that was already under way when its trigger was stopped, or a request admitted before the sessions were revoked, can make a chat
    // or accept an invite after the steps above. Nothing new is admitted from here, so the chats, what hangs off them and the grants go once more.
    await context.step.do(
        "delete-user-thread-metadata-final",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserThreadMetadata,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-thread-metadata-final") },
            ),
    );
    await eraseThreadCascade("delete-user-thread-cascade-final");

    const { deletion_steps: deletionSteps } = internal.gdpr.steps;
    const beforeThreads = [
        { call: deletionSteps.deleteUserDocuments, name: "delete-user-documents-final" },
        { call: deletionSteps.deleteUserPresentations, name: "delete-user-presentations-final" },
        { call: deletionSteps.deleteUserPersistentStreams, name: "delete-user-persistent-streams-final" },
        { call: steps.deleteUserSubAgentRuns, name: "delete-user-sub-agent-runs-final" },
    ];
    const afterThreads = [
        { call: steps.deleteUserIntegrations, name: "delete-user-integrations-final" },
        { call: steps.deleteUserThreadSummaries, name: "delete-user-thread-summaries-final" },
        { call: steps.deleteUserGrantRevisions, name: "delete-user-grant-revisions-final" },
    ];
    const drainEach = async (drains: typeof beforeThreads): Promise<void> => {
        for (const { call, name } of drains) {
            await drain(name, async (round) => await context.run(call, { userId: args.userId }, { dedupId: stepDedupId(scope, name, round) }));
        }
    };

    await drainEach(beforeThreads);
    await eraseThreads("delete-user-threads-final", MAX_FINAL_THREAD_WALK_STEPS);
    await drainEach(afterThreads);

    // Before the invites, which lead there.
    for (let round = 0; await pseudonymiseAuthor(`pseudonymise-chat-author-final-${String(round)}`); round += 1) {
        if (round >= STOPPED_REPLY_WAIT_ROUNDS) {
            throw new Error("pseudonymise-chat-author-final: a stopped reply was still settling after the wait");
        }

        await context.step.sleep(`stopped-replies-wait-${String(round)}`, "1 minute");
    }

    // Every chat invite that names them, on anyone's chat: an invite outlives its use, and the chat it was for.
    await drain(
        "delete-user-thread-invites",
        async (round) =>
            await context.run(
                steps.deleteUserThreadInvites,
                { userEmail: args.userEmail, userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-thread-invites", round) },
            ),
    );

    // A follow write admitted before the sessions were revoked can land after the first drain. Nothing new is admitted
    // once the auth records are gone, so this drain is the authoritative one.
    await drain(
        "delete-user-follow-rows-final",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserFollowRows,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-follow-rows-final", round) },
            ),
    );

    // An Event recorded before the sessions were revoked can land after the first Events drain, as a follow row can. The
    // final drain takes what is left once no new one is admitted.
    await drain(
        "delete-user-mcp-events-final",
        async (round) =>
            await context.run(
                internal.public_api.gdpr.deleteUserMcpEvents,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-mcp-events-final", round) },
            ),
    );

    // A memory's vector re-embedded while the memory steps ran, or the cleanup record of one whose delete failed, lands
    // after those steps. Re-embeds stand down once the erasure is under way (`insertBatch`, `linkMemoryEmbeddings`), so this
    // last walk takes what one finishing in between left: the records from the start, then the vectors.
    let finalCleanupCursor: string | null | undefined;

    await drain("delete-user-memory-reflection-final", async (round) => {
        const result = (await context.run(
            internal.memory.gdpr.deleteUserMemoryReflectionData,
            { cleanupCursor: finalCleanupCursor, userId: args.userId },
            { dedupId: stepDedupId(scope, "delete-user-memory-reflection-final", round) },
        )) as { cleanupCursor: string | null; hasMore: boolean };

        finalCleanupCursor = result.cleanupCursor;

        return result;
    });
    await drain(
        "delete-user-embeddings-final",
        async (round) =>
            await context.run(steps.deleteUserEmbeddings, { userId: args.userId }, { dedupId: stepDedupId(scope, "delete-user-embeddings-final", round) }),
    );

    await drain(
        "delete-user-identity",
        async (round) =>
            await context.run(
                steps.deleteUserIdentity,
                { userEmail: args.userEmail, userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-identity", round) },
            ),
    );
    // A plugin skill create that passed its erasing check just before the first skill and plugin sweeps can still commit its global
    // rows after them. Nothing new is admitted from here, so these repeat the sweeps and take what landed late. Before the history
    // purge, because the skill deletes are audited.
    await context.step.do(
        "delete-user-skills-final",
        async () =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSkills,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-skills-final") },
            ),
    );
    await drain(
        "delete-user-skill-history-final",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSkillHistory,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-skill-history-final", round) },
            ),
    );
    await drain(
        "delete-user-plugins-final",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserPlugins,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-plugins-final", round) },
            ),
    );

    // A snapshot create that began before the erasing marker writes nothing past its deadline, the marker's time plus the create lease
    // (`chat/lib/snapshot-lease.ts`). The last drain below starts only once that time and a margin have passed, so every row such a
    // create wrote, whether or not it lived to look again or to back out, is in the tables the drain reads. The marker went up before
    // `erase-pins-grace`, so the wait is nearly always already over; it is here so the drain does not rest on how long the steps between
    // happened to take. A create that starts after the marker refuses (the draft reads it).
    await waitUntilClear(
        { check: "snapshot-creates-in-flight", wait: "snapshot-creates-wait" },
        SNAPSHOT_CREATE_WAIT_ROUNDS,
        "snapshot-creates-in-flight: a snapshot create could still write after the wait",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.snapshotCreatesInFlight,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "snapshot-creates-in-flight", round) },
            ),
    );

    // The snapshot links once more, while the erasing marker still stands: a create that began before the marker, and wrote its rows
    // after the first drain above, is taken here (a create that starts after the marker refuses, and one that looks again after its
    // inserts backs them out: `chat/snapshots.ts#createSnapshot`). The wait above is what makes this a fence: no create that saw no
    // marker can still write, so none can land a row after the drain's scans, and one that died holding rows left them by their ids.
    await drain(
        "delete-user-snapshots-final",
        async (round) =>
            await context.run(
                internal.gdpr.steps.deletion_steps.deleteUserSnapshots,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "delete-user-snapshots-final", round) },
            ),
    );

    // The suggestion queue: suggestions against the account's items and its pending ones go, decided ones it wrote are
    // pseudonymised (`content-proposals/gdpr.ts`).
    await drain(
        "erase-content-proposals",
        async (round) =>
            await context.run(
                internal.content_proposals.gdpr.eraseContentProposals,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "erase-content-proposals", round) },
            ),
    );

    // The sharing history the account is part of: its id in a row becomes the marker, and a row with no live person left goes
    // (`sharing-history/gdpr.ts`). After the final snapshot drain, so no create that began before the erasing marker can still write.
    await drain(
        "anonymise-sharing-events",
        async (round) =>
            await context.run(
                internal.sharing_history.gdpr.anonymiseSharingEvents,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "anonymise-sharing-events", round) },
            ),
    );

    // The audit logs of the account's organizations: its id in a row becomes the marker (`organization-security/audit-gdpr.ts`).
    await drain(
        "anonymise-audit-events",
        async (round) =>
            await context.run(
                internal.organization_security.audit_gdpr.anonymiseAuditEvents,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "anonymise-audit-events", round) },
            ),
    );

    // The admin audit log keeps its entries and loses who they name (`admin/gdpr.ts`). After the user row is gone: an administrator's action on
    // the person, or the person's own as an administrator, can no longer write their address behind this step.
    await drain(
        "anonymise-admin-audit-log",
        async (round) =>
            await context.run(steps.anonymiseAdminAuditLog, { userId: args.userId }, { dedupId: stepDedupId(scope, "anonymise-admin-audit-log", round) }),
    );

    // Last data step: every audited delete above wrote a `documentHistory` snapshot.
    await drain(
        "purge-user-document-history",
        async (round) =>
            await context.run(steps.purgeUserDocumentHistory, { userId: args.userId }, { dedupId: stepDedupId(scope, "purge-user-document-history", round) }),
    );

    // The pins, tags and routes are gone, and nothing after this point touches them. The marker names the account, and an erasing marker
    // never expires, so it goes before PostHog and the completion below: a PostHog failure must not leave it behind (`lib/account-moves.ts`).
    await context.step.do(
        "end-account-erasure",
        async () =>
            await context.run(
                internal.lib.account_moves.endAccountMoveFor,
                { kind: "erasing", userId: args.userId },
                { dedupId: stepDedupId(scope, "end-account-erasure") },
            ),
    );

    // The lease rows of the account go in batches, until none is left: admissions reclaim only a few per call, and a row that stays
    // names the account after the erasure completes.
    await drain(
        "reclaim-pin-write-leases",
        async (round) =>
            await context.run(
                internal.lib.account_moves.reclaimPinWriteLeasesFor,
                { userId: args.userId },
                { dedupId: stepDedupId(scope, "reclaim-pin-write-leases", round) },
            ),
    );

    // --- Phase 5: Delete external analytics data ---

    // Throws on a PostHog failure, so the step retries and the request is never
    // marked completed (nor the confirmation mailed) while the person may remain.
    // Not "delete-post-hog-person": the old action returned null even on a failed
    // delete, and a run that cached that result would replay it instead of erasing.
    let postHogOutcome: unknown;

    try {
        postHogOutcome = await context.step.do(
            "erase-post-hog-person",
            async () =>
                await context.run(
                    internal.gdpr.steps.posthog_steps.deletePostHogPerson,
                    { userId: args.userId },
                    { dedupId: stepDedupId(scope, "erase-post-hog-person") },
                ),
        );
    } catch (error) {
        // Retries are exhausted. Everything else is already erased, so leaving the request
        // `processing` would hide this until the 30-day sweep: mark it failed and audit it
        // (a fixed message; the raw error carries the provider response), then rethrow so the
        // instance errors and never reaches completion. Unlike the export workflow this does not
        // return: the data is already gone, so the operator must see a failed instance, and a
        // re-run is safe (every step is idempotent) and ends in `completed` once PostHog works,
        // as does the scheduled retry. Both `failed` writes are conditional (`fromStatus`): a retry
        // or a re-run may have completed the request meanwhile, and that must not be reversed.
        // With chats left as well, that is what the request says, and no retry may complete it (`recordPostHogRetrySuccess`).
        const failedMessage = walkFailure === undefined ? POSTHOG_FAILED_MESSAGE : CHATS_LEFT_MESSAGE;

        try {
            await context.run(internal.gdpr.functions.updateRequestProgress, {
                errorMessage: failedMessage,
                fromStatus: ["processing", "failed"],
                requestId: args.requestId,
                status: "failed",
            });
        } catch {
            // Best-effort, as below: a failing status write must not skip the minimisation that follows.
        }

        try {
            await context.step.do(
                "log-audit-posthog-failed",
                async () =>
                    await context.run(internal.gdpr.functions.logAudit, {
                        action: "deletion_failed",
                        details: JSON.stringify({ requestId: args.requestId }),
                        performedBy: "system",
                        userId: args.userId,
                    }),
            );
        } catch {
            // Best-effort: the data is already erased, and a failing audit must neither skip the
            // minimisation below nor replace the PostHog error the instance reports.
        }

        // Only the analytics erasure is retried, from the scheduler (`gdpr/posthog-retry.ts`): the
        // user can no longer sign in to ask again, and nothing else is left to do. The step gets
        // a long retry budget of its own, and `dedupId` keeps a retried attempt from queueing a
        // second job. The step also moves a still-`processing` request to `failed`, so the
        // status writes above being swallowed cannot strand the first attempt. If even that is
        // exhausted the error is logged at error level, never allowed to mask `error`.
        // `dedupId` must differ per FAILURE, not per request: the workflow's dedup table answers
        // a reused id with the first call's cached result without executing, so a re-run that
        // failed again would never start its own chain. The id comes from a step of its own,
        // which is durable, so a retried scheduling step still reuses it.
        let isEmailKept = false;

        try {
            const failureId = await context.step.do("post-hog-retry-failure-id", async () => crypto.randomUUID());

            // The mutation numbers the chain itself, from rows it writes in the same transaction. It
            // answers `false` when the request had already ended (a retry may have just completed it
            // and still owe the confirmation), so any answer, not only `true`, keeps the address.
            await context.step.do(
                "schedule-post-hog-retry",
                SCHEDULE_RETRY_STEP_CONFIG,
                async () =>
                    await context.run(
                        internal.gdpr.posthog_retry.schedulePostHogRetry,
                        {
                            failureId: String(failureId),
                            requestId: args.requestId,
                            userEmail: args.userEmail,
                            ...(args.userLanguage !== undefined && { userLanguage: args.userLanguage }),
                            userId: args.userId,
                        },
                        { dedupId: `post-hog-retry:${args.requestId}:${String(failureId)}` },
                    ),
            );

            isEmailKept = true;
        } catch (scheduleError) {
            gdprLogger.error(`Analytics erasure retry for request ${args.requestId} could not be scheduled`, scheduleError);
        }

        // Minimise after the failure audit, as on the success path. A retry (queued, or one that
        // completed the request meanwhile) still needs the address for the confirmation email, and
        // clears it when its confirmation is settled or its chain ends: this request keeps it until
        // then. Without a retry nothing ever would, so the address goes now, unless chats are left: the re-run confirms to it. Its own failure must not replace the PostHog error the instance
        // reports; a re-run minimises again (the step is idempotent).
        try {
            await context.step.do(
                "minimise-gdpr-records-posthog-failed",
                async () =>
                    await context.run(steps.minimiseGdprRecords, {
                        userId: args.userId,
                        ...((isEmailKept || walkFailure !== undefined) && { retainEmailOf: args.requestId }),
                    }),
            );
            // Minimisation clears every request's free-text `errorMessage`. This one is a fixed,
            // non-personal string, so put it back: the user's status must still say what failed.
            await context.run(internal.gdpr.functions.updateRequestProgress, {
                errorMessage: failedMessage,
                fromStatus: ["processing", "failed"],
                requestId: args.requestId,
                status: "failed",
            });
        } catch {
            // Deliberately swallowed: `error` below is the root cause.
        }

        throw error;
    }

    if (walkFailure !== undefined) {
        // Chats are left. The person can no longer sign in to ask again, so an operator must see a failed request and a failed instance. A
        // re-run as a NEW instance is safe (every step is idempotent) and walks the chats again (`gdpr/README.md`).
        const markFailed = async () =>
            await context.run(internal.gdpr.functions.updateRequestProgress, {
                errorMessage: CHATS_LEFT_MESSAGE,
                fromStatus: ["processing", "failed"],
                requestId: args.requestId,
                status: "failed",
            });

        try {
            await markFailed();
        } catch {
            // Best-effort, like the two below: none may skip the next one or replace the failure the instance reports.
        }

        try {
            await context.step.do(
                "log-audit-chats-left",
                async () =>
                    await context.run(
                        internal.gdpr.functions.logAudit,
                        {
                            action: "deletion_failed",
                            details: JSON.stringify({ requestId: args.requestId }),
                            performedBy: "system",
                            userId: args.userId,
                        },
                        { dedupId: stepDedupId(scope, "log-audit-chats-left") },
                    ),
            );
        } catch {
            // Best-effort, as above.
        }

        try {
            // The re-run confirms to this request's address; every other record is minimised now, as when the analytics erasure fails.
            await context.step.do(
                "minimise-gdpr-records-chats-left",
                async () =>
                    await context.run(
                        steps.minimiseGdprRecords,
                        { retainEmailOf: args.requestId, userId: args.userId },
                        { dedupId: stepDedupId(scope, "minimise-gdpr-records-chats-left") },
                    ),
            );
            // Minimisation clears the message, which holds nothing personal and says what an operator has to do.
            await markFailed();
        } catch {
            // Best-effort, as above.
        }

        throw walkFailure;
    }

    // Only the transition from an open request is this run's: a scheduled retry that completed the
    // request first has written its own `deletion_completed` and owes its own confirmation, so a
    // second audit row, minimisation and mail would double it (and clear the address it still needs).
    const isCompleted = await context.step.do(
        "complete-deletion-request",
        async () =>
            await context.run(
                internal.gdpr.functions.updateRequestProgress,
                {
                    fromStatus: ["processing", "failed"],
                    progress: 100,
                    requestId: args.requestId,
                    status: "completed",
                },
                { dedupId: stepDedupId(scope, "complete-deletion-request") },
            ),
    );

    if (isCompleted === false) {
        return;
    }

    await context.step.do(
        "log-audit",
        async () =>
            await context.run(
                internal.gdpr.functions.logAudit,
                {
                    action: "deletion_completed",
                    // deleted | no_profile (verified project, no such person) | skipped (not configured: nothing was erased there).
                    details: JSON.stringify({ posthog: postHogOutcome, requestId: args.requestId }),
                    performedBy: "system",
                    userId: args.userId,
                },
                { dedupId: stepDedupId(scope, "log-audit") },
            ),
    );

    // After the final audit write: keep the compliance record, minus the PII.
    await context.step.do(
        "minimise-gdpr-records",
        async () => await context.run(steps.minimiseGdprRecords, { userId: args.userId }, { dedupId: stepDedupId(scope, "minimise-gdpr-records") }),
    );

    // Last, and best effort: the deletion is complete and minimised whether or not this goes out, so
    // a failing mail must not fail the instance after the fact. The address comes from the workflow's
    // own params (the request row is minimised by now); the claim is shared with the scheduled retry,
    // so a re-run of a request the retry already confirmed mails nothing while the claim lasts (a
    // re-run no longer starts over a completed request at all). A send that is exhausted keeps the
    // claim: nothing keeps the address afterwards, so there is nothing a later sender could send.
    try {
        const isEmailClaimed = await context.step.do(
            "claim-deletion-confirmed-email",
            async () =>
                await context.run(
                    internal.lib.claim_once.claimKey,
                    {
                        key: args.requestId,
                        scope: DELETION_CONFIRMATION_EMAIL_SCOPE,
                        ttlMs: DELETION_CONFIRMATION_CLAIM_TTL_MS,
                    },
                    { dedupId: stepDedupId(scope, "claim-deletion-confirmed-email") },
                ),
        );

        if (isEmailClaimed) {
            await context.step.do(
                "send-deletion-confirmed-email-action",
                async () =>
                    await context.run(
                        internal.gdpr.steps.email_steps.sendDeletionConfirmedEmailAction,
                        {
                            requestId: args.requestId,
                            userEmail: args.userEmail,
                            ...(args.userLanguage !== undefined && { userLanguage: args.userLanguage }),
                        },
                        { dedupId: stepDedupId(scope, "send-deletion-confirmed-email-action") },
                    ),
            );
        }
    } catch (error) {
        gdprLogger.error(`Deletion confirmation email for request ${args.requestId} was not sent (${error instanceof Error ? error.name : "unknown"})`);
    }
};

export const accountDeletionWorkflowConfig: WorkflowConfig<DeletionParams, void> = {
    handler: async (workflowContext): Promise<void> => {
        try {
            await eraseAccount(workflowContext);
        } catch (error) {
            // A paused run goes on later: that is no failure.
            if (error instanceof Error && error.message === ENGINE_PAUSE) {
                throw error;
            }

            // A step that ran out of retries ends the run here. While the request stays open the person cannot sign in
            // (`auth/deletion-sign-in-guard.ts`), so it is failed at once: they can ask again, and an operator sees it. One that failed for a
            // reason of its own, or ended, keeps what it says.
            const { event, params } = workflowContext;

            try {
                await onUserShard(workflowContext, params.userId).run(
                    internal.gdpr.functions.updateRequestProgress,
                    {
                        errorMessage: DELETION_STOPPED_MESSAGE,
                        fromStatus: ["pending", "processing"],
                        requestId: params.requestId,
                        status: "failed",
                    },
                    { dedupId: stepDedupId(`${params.requestId}:${event.instanceId}`, "fail-stopped-deletion") },
                );
            } catch (statusError) {
                gdprLogger.error(`Deletion request ${params.requestId} stopped and could not be marked failed; the sweep does it later`, statusError);
            }

            throw error;
        }
    },
};

export default accountDeletionWorkflowConfig;

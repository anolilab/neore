/**
 * Writing a guide with a coding agent on one of the user's own computers, in a local checkout of the repository.
 *
 * - `startHostGuide` (action) reads the pull request from the host, builds the prompt and hands it to
 *   `beginHostGuide` (mutation), which reserves the guide row, starts a host session for the approved (agent, folder)
 *   pair and sends the prompt, all in ONE transaction: if the computer cannot take the call, nothing is left behind.
 * - The turn then runs like any host turn. When it ends, `guide-host-end.ts#settleHostGuide` fails the guide or queues
 *   `finalizeHostGuide`, which reads the agent's answer, checks it against the diff exactly as the cloud path does
 *   (`assembleGuide`) and saves it.
 *
 * Host turns write no usage row and charge no credit, so unlike the cloud path nothing is charged here.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { readHostTranscript } from "../acp/lib/finish";
import { authAction, rateLimit } from "../lib/crpc";
import { enqueueJob } from "../lib/job-queue";
import { getUserTier } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { openHost } from "./open-host";
import { guideFromHostAnswer, hostSentOf, patchHashesOf, promptInputOf, readPullRequestForGuide } from "./guide-generate";
import { reserveGuide } from "./guide-internal";
import { extractJsonObject } from "./guide-logic";
import { buildHostGuidePrompt, HOST_PROMPT_MAX_BYTES, hostPromptBytes } from "./guide-prompt";
import { checkHostTarget, startHostTurn, unavailableReason, vHostOffer, vUnavailable } from "./host-turn";
import { readFromHost } from "./read-host";
import { vEarlierSent, vFailed } from "./validators";

/**
 * Reserves the guide, starts the session and sends the prompt. A refusal after the first write THROWS, so the guide
 * row, the thread, the session and the claim are rolled back together rather than left as a guide that spins.
 */
export const beginHostGuide = internalMutation
    .input({
        ...vHostOffer,
        // The earlier findings the prompt showed under short ids: the answer is read long after, and is mapped back from here.
        earlierSent: v.optional(v.array(vEarlierSent)),
        headSha: v.string().max(MAX_LENGTH.short),
        // An admin acting as the person: the computer is sent no account guidance with the prompt.
        impersonated: v.optional(v.boolean()),
        instructions: v.string().max(MAX_LENGTH.long),
        number: v.number(),
        // The caller's verified active organization: the agent is started under its cap, and the thread is filed there.
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        plan: v.union(v.literal("free"), v.literal("premium")),
        repository: v.string().max(MAX_LENGTH.short),
        text: v.string().max(MAX_LENGTH.document),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.union(
            v.object({ status: v.literal("started"), threadId: v.string() }),
            v.object({ status: v.union(v.literal("folder_mismatch"), v.literal("not_allowed"), v.literal("running")) }),
            vUnavailable,
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const { userId } = args;
        const target = await checkHostTarget(ctx, args);

        if (target.status !== "ready") {
            return target;
        }

        const reserved = await reserveGuide(ctx, {
            earlierSent: args.earlierSent,
            headSha: args.headSha,
            instructions: args.instructions,
            number: args.number,
            repository: args.repository,
            source: "host",
            userId,
        });

        if (reserved.status === "running") {
            return { status: "running" as const };
        }

        // The guide works on a pull request's own branch, which may be checked out in the folder already: never in a worktree of its own.
        const threadId = await startHostTurn(ctx, args, { plan: args.plan, project: target.project, text: args.text, worktree: false });

        await ctx.db.patch("pullRequestGuides", reserved.guideId, { threadId });

        ctx.log.event("source_control.guide_requested", { source: "host" });

        return { status: "started" as const, threadId };
    });

/**
 * Asks the user's coding agent, on the computer they chose, to write the guide. The head commit comes from the host
 * here, never from the page; the agent reads the change with read-only git and answers with the same JSON the cloud
 * model does, which is checked the same way before anything is kept.
 */
export const startHostGuide = authAction
    .use(rateLimit("sourceControl/guide"))
    .input({
        ...vHostOffer,
        instructions: v.string().max(MAX_LENGTH.long),
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.short),
    })
    .output(
        v.union(
            v.object({ status: v.literal("started"), threadId: v.string() }),
            v.object({
                status: v.union(v.literal("folder_mismatch"), v.literal("guest"), v.literal("not_allowed"), v.literal("running"), v.literal("too_large")),
            }),
            vUnavailable,
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { plan, userId } = ctx.user;
        const flags = await ctx.runQuery(internal.auth.functions.getUserAuthFlagsQuery, { userId });

        if (flags.isAnonymous) {
            ctx.log.event("source_control.start_host_guide", { status: "guest" });

            return { status: "guest" as const };
        }

        const { driver, readToken } = await openHost(ctx, userId, args.repository);
        const token = await readToken();
        const read = await readFromHost(
            driver,
            token,
            async (request) => await readPullRequestForGuide(driver, request, { number: args.number, repository: args.repository }),
        );

        if (read.status !== "ok") {
            ctx.log.event("source_control.start_host_guide", { status: read.status });

            return { status: read.status };
        }

        const instructions = args.instructions.trim();
        const open = await ctx.runQuery(internal.source_control.findings_internal.readOpenFindings, {
            number: args.number,
            repository: args.repository,
            userId,
        });
        const { earlierSent, text } = buildHostGuidePrompt(promptInputOf(read, instructions, open));

        // The reviewer's own instructions are the one part that is not trimmed to fit.
        if (hostPromptBytes(text) > HOST_PROMPT_MAX_BYTES) {
            ctx.log.event("source_control.start_host_guide", { status: "too_large" });

            return { status: "too_large" as const };
        }

        try {
            const begun = await ctx.runMutation(internal.source_control.guide_host.beginHostGuide, {
                agentKey: args.agentKey,
                deviceId: args.deviceId,
                earlierSent,
                folderId: args.folderId,
                headSha: read.headSha,
                ...(ctx.user.impersonatedBy && { impersonated: true }),
                instructions,
                number: args.number,
                organizationId: ctx.user.activeOrganization?.id,
                plan: getUserTier({ plan: plan ?? null }) === "premium" ? "premium" : "free",
                repository: args.repository,
                text,
                userId,
            });

            ctx.log.event("source_control.start_host_guide", { status: begun.status });

            return begun;
        } catch (error) {
            const reason = unavailableReason(error);

            if (reason === null) {
                throw error;
            }

            ctx.log.event("source_control.start_host_guide", { reason, status: "unavailable" });

            return { reason, status: "unavailable" as const };
        }
    });

/** The agent's answer and what it was asked, for the finalizer. `null` when the guide is gone, is not waiting for this turn, or the turn is not its own. */
export const readHostGuideAnswer = internalQuery
    .input({ guideId: v.id("pullRequestGuides"), streamId: v.id("persistentStreams"), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.null(),
            v.object({
                answer: v.union(v.string(), v.null()),
                earlierSent: v.array(vEarlierSent),
                headSha: v.string(),
                number: v.number(),
                repository: v.string(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const guide = await ctx.db.pullRequestGuides.findFirst({ where: { _id: args.guideId, userId: args.userId } });
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId, userId: args.userId } });

        if (!guide || guide.status !== "generating" || !stream || guide.threadId === undefined || guide.threadId !== stream.threadId) {
            return null;
        }

        const { text } = await readHostTranscript(ctx, stream._id);
        const answer = extractJsonObject(text);

        return {
            answer: answer === null ? null : JSON.stringify(answer),
            earlierSent: guide.earlierSent ?? [],
            headSha: guide.headSha,
            number: guide.number,
            repository: guide.repository,
        };
    });

/** Queues {@link finalizeHostGuide} once the turn-ending mutation has committed (`guide-host-end.ts#settleHostGuide`). */
export const queueHostGuideFinalize = internalAction
    .input({ guideId: v.id("pullRequestGuides"), streamId: v.id("persistentStreams"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args }) => {
        await enqueueJob(internal.source_control.guide_host.finalizeHostGuide, args, { shardKey: args.userId });

        return null;
    });

/**
 * Turns a finished host turn into a guide. Idempotent: `saveGuide` and `failGuide` only take a row still `generating`,
 * so a redelivery changes nothing. The agent's line numbers are checked against the diff the host shows NOW, so a pull
 * request that moved since the agent read it fails the guide (`head_moved`) rather than checking one diff against another.
 */
export const finalizeHostGuide = internalAction
    .input({ guideId: v.id("pullRequestGuides"), streamId: v.id("persistentStreams"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const { guideId, userId } = args;
        const row = await ctx.runQuery(internal.source_control.guide_host.readHostGuideAnswer, args);

        if (!row) {
            return null;
        }

        const fail = async (failure: "head_moved" | "host_error" | "no_answer" | "not_connected"): Promise<null> => {
            await ctx.runMutation(internal.source_control.guide_internal.failGuide, { failure, guideId, userId });

            return null;
        };

        // An answer that is not there needs no host read to be refused.
        if (row.answer === null) {
            return await fail("no_answer");
        }

        const { driver, readToken } = await openHost(ctx, userId, row.repository);
        const token = await readToken();
        const read = await readFromHost(
            driver,
            token,
            async (request) => await readPullRequestForGuide(driver, request, { number: row.number, repository: row.repository }),
        );

        if (read.status !== "ok") {
            return await fail(read.status === "not_connected" || read.status === "needs_reconnect" ? "not_connected" : "host_error");
        }

        const checked = guideFromHostAnswer(read, row.headSha, row.answer, row.earlierSent);

        if ("failure" in checked) {
            return await fail(checked.failure);
        }

        const { guide } = checked;

        await ctx.runMutation(internal.source_control.guide_internal.saveGuide, {
            fold: {
                earlier: guide.earlier,
                found: guide.findings,
                hashes: await patchHashesOf(read.files),
                sent: hostSentOf(read.files),
                total: read.files.length + guide.leftOut,
            },
            guideId,
            headSha: read.headSha,
            leftOut: guide.leftOut,
            proposals: guide.proposals.filter((proposal) => proposal.kind === "label"),
            stops: guide.stops,
            summary: guide.summary,
            userId,
        });
        ctx.log.event("source_control.guide_generated", {
            files: read.files.length,
            proposals: guide.proposals.length,
            source: "host",
            stops: guide.stops.length,
        });

        return null;
    });

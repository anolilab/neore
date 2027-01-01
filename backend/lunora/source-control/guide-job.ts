/**
 * The cloud guide job, on the jobs queue: read the pull request with the user's own token, ask the utility model
 * through the gateway, assemble, save. `runJobOnce` claims the job before it runs, so a redelivery never reaches the
 * paid model call a second time; a delivery that dies mid-run is failed by `failAbandonedGuide`.
 *
 * Every outcome lands on the guide row (`ready` or `failed` with a code). Nothing here can write to the host: the reads
 * come through `GuideReads` and the model's answer only becomes a proposal.
 */
import { generateObject } from "ai";
import { v } from "lunorash/server";
import z from "zod/v4";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import { gatewayFetch } from "../lib/services";
import { getUtilityModel } from "../lib/utility-model";
import { withUserSensitiveTerms } from "../chat/lib/sensitive-terms-read";
import { MAX_LENGTH } from "../lib/validators";
import { openHost } from "./open-host";
import { buildGuide, patchHashesOf, readPullRequestForGuide } from "./guide-generate";
import type { AskModel } from "./guide-generate";
import { readFromHost } from "./read-host";

/** A guide over a large diff takes a while; a hung gateway must not hold the job for ever. */
const GUIDE_TIMEOUT_MS = 180_000;

const GUIDE_MAX_OUTPUT_TOKENS = 12_000;

/**
 * Loose on purpose: the structure is `assembleGuide`'s to decide, so a model that gets a role or a kind wrong still
 * answers, and the odd part is dropped rather than failing the whole guide.
 */
export const guideOutputSchema = z.object({
    earlier: z.array(z.object({ id: z.string(), line: z.number().nullish(), state: z.string() })).optional(),
    proposals: z
        .array(
            z.object({
                body: z.string().optional(),
                kind: z.string(),
                line: z.number().optional(),
                name: z.string().optional(),
                path: z.string().optional(),
                reason: z.string().optional(),
                severity: z.string().optional(),
                side: z.string().optional(),
                startLine: z.number().nullish(),
                title: z.string().optional(),
            }),
        )
        .optional(),
    stops: z.array(
        z.object({
            explanation: z.string(),
            files: z.array(z.object({ path: z.string(), ranges: z.array(z.object({ end: z.number(), side: z.string(), start: z.number() })).optional() })),
            role: z.string(),
            title: z.string(),
        }),
    ),
    summary: z.string(),
});

export const runCloudGuide = internalAction
    .input({
        guideId: v.id("pullRequestGuides"),
        /** Set by `runJobOnce`: the claim key. */
        jobId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The organization the request came from (`generateGuide`): its model list holds for the job's model. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const { guideId, userId } = args;
        const row = await ctx.runQuery(internal.source_control.guide_internal.readGuideForJob, { guideId, userId });

        if (!row) {
            return null;
        }

        const fail = async (failure: "host_error" | "model_error" | "not_connected" | "too_large"): Promise<null> => {
            await ctx.runMutation(internal.source_control.guide_internal.failGuide, { failure, guideId, userId });

            return null;
        };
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

        // The quota may have refused while the pull request was being read: the row is failed then, and nothing is spent.
        if (!(await ctx.runQuery(internal.source_control.guide_internal.readGuideForJob, { guideId, userId }))) {
            return null;
        }

        const ask: AskModel = async ({ prompt, system }) => {
            const { object } = await generateObject({
                abortSignal: AbortSignal.timeout(GUIDE_TIMEOUT_MS),
                maxOutputTokens: GUIDE_MAX_OUTPUT_TOKENS,
                model: await withUserSensitiveTerms(
                    ctx,
                    userId,
                    await getUtilityModel(gatewayFetch(ctx), {
                        rules: await loadModelFilterRules(ctx, userId, { organizationId: args.organizationId ?? null }),
                        userId,
                    }),
                ),
                prompt,
                schema: guideOutputSchema,
                system,
                temperature: 0.2,
            });

            return object;
        };

        try {
            const open = await ctx.runQuery(internal.source_control.findings_internal.readOpenFindings, {
                number: row.number,
                repository: row.repository,
                userId,
            });
            const { guide, sent } = await buildGuide(read, row.instructions, ask, open);
            const saved = await ctx.runMutation(internal.source_control.guide_internal.saveGuide, {
                fold: {
                    earlier: guide.earlier,
                    found: guide.findings,
                    hashes: await patchHashesOf(read.files),
                    sent,
                    total: read.files.length + guide.leftOut,
                },
                guideId,
                headSha: read.headSha,
                leftOut: guide.leftOut,
                // New guides keep only label proposals here: a comment proposal is a finding in the store.
                proposals: guide.proposals.filter((proposal) => proposal.kind === "label"),
                stops: guide.stops,
                summary: guide.summary,
                userId,
            });

            ctx.log.event("source_control.guide_generated", {
                files: read.files.length,
                proposals: guide.proposals.length,
                saved,
                source: "cloud",
                stops: guide.stops.length,
            });
        } catch (error) {
            ctx.log.event("source_control.guide_failed", { message: error instanceof Error ? error.message : "unknown", source: "cloud" });

            return await fail("model_error");
        }

        return null;
    });

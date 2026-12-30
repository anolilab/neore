/**
 * GET /v1/usage — Usage dashboard data.
 *
 * Returns aggregated usage data for the authenticated user/org.
 * Phase 1d: accessible via HMAC (internal) and Bearer (SaaS) auth.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import type { HonoEnv } from "../../env.js";
import { internalAuth } from "../../middleware/auth.js";
import type { UsageRange } from "../../usage/aggregator.js";
import { sumByDay, summarise, UsageAggregator } from "../../usage/aggregator.js";

/** The most ranges one read takes: the days the log keeps, and one to compare them with. */
const MAX_RANGES = 91;

/** `name:from:to`, comma-separated, in epoch ms. */
const rangesSchema = z
    .string()
    .regex(/^[\w-]{1,20}:\d{1,13}:\d{1,13}(?:,[\w-]{1,20}:\d{1,13}:\d{1,13})*$/)
    .transform((value) =>
        value.split(",").map((entry): UsageRange => {
            const [name = "", from, to] = entry.split(":", 3);

            return { from: Number(from), name, to: Number(to) };
        }),
    )
    .refine((ranges) => ranges.length <= MAX_RANGES, `At most ${MAX_RANGES} ranges`);

const usageRouter = new OpenAPIHono<HonoEnv>();

usageRouter.openapi(
    {
        method: "get",
        middleware: [internalAuth] as const,
        path: "/v1/usage",
        request: {
            query: z.object({
                period: z.string().optional().default("30"),
                ranges: rangesSchema.optional().openapi({
                    description:
                        "Instead of `period`: the ranges to sum, as comma-separated `name:from:to` in epoch milliseconds (`to` not included). Rows carry the name as their `date`.",
                    type: "string",
                }),
                userId: z.string(),
            }),
        },
        responses: {
            200: {
                content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
                description: "Usage summary",
            },
        },
        summary: "Get usage summary",
        tags: ["Usage"],
    },
    async (c) => {
        const { period, ranges, userId } = c.req.valid("query");
        const days = Math.trunc(Number(period)) || 30;

        const aggregator = new UsageAggregator(c.env);
        const byDayModel = ranges ? await aggregator.getUserUsageInRanges(userId, ranges) : await aggregator.getUserDailyUsage(userId, days);

        return c.json({ ...summarise(byDayModel, days), byDayModel, dailyBreakdown: sumByDay(byDayModel) }, 200);
    },
);

export { usageRouter };

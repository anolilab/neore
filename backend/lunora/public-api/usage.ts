/** `GET /usage`: the settings page's own usage reads (`usage/`, `saas/usage-functions.ts`) in one answer. */
import type { HttpActionCtx } from "lunorash/server";
import type z from "zod/v4";

import { api } from "../_generated/api";
import { addDays, usageDayOf } from "../usage/activity-logic";
import { PublicApiError } from "./errors";
import type { zUsageSchema } from "./schemas";
import { zUsageQuerySchema } from "./schemas";

type Usage = z.infer<typeof zUsageSchema>;
type Breakdown = NonNullable<Usage["breakdown"]>;

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
/** What the gateway keeps per model (`getMyUsage`). */
const MAX_MODEL_DAYS = 90;

const parseDays = (value: string | undefined, max: number): number => {
    if (value === undefined) {
        return DEFAULT_DAYS;
    }

    const days = Number(value);

    if (!Number.isSafeInteger(days) || days < 1 || days > max) {
        throw new PublicApiError(
            "invalid_request",
            `\`days\` must be a whole number from 1 to ${String(max)}${max === MAX_MODEL_DAYS ? " with `by=model`" : ""}.`,
        );
    }

    return days;
};

const costliestFirst = (items: Breakdown["items"]): Breakdown["items"] => items.toSorted((a, b) => b.costMicrodollars - a.costMicrodollars);

const readBreakdown = async (ctx: HttpActionCtx, by: Breakdown["by"], days: number, fromDate: string): Promise<Breakdown> => {
    if (by === "model") {
        const { byModel } = await ctx.runAction(api.saas.usage_functions.getMyUsage, { days });
        const items = Object.entries(byModel).map(([id, { cost, requests, tokens }]) => {
            return { costMicrodollars: cost, id, name: id, requests, tokens };
        });

        return { by, items: costliestFirst(items), truncated: false };
    }

    if (by === "project") {
        const { noProject, otherProjects, projects, truncated } = await ctx.runQuery(api.usage.activity.getProjectBreakdown, { fromDate });
        const rest = [
            ...(otherProjects ? [{ ...otherProjects, id: null, name: "Other projects" }] : []),
            ...(noProject.replies > 0 ? [{ ...noProject, id: null, name: "No project" }] : []),
        ];
        const items = projects.map(({ projectKey, title, ...totals }) => {
            return { ...totals, id: projectKey, name: title ?? null };
        });

        return { by, items: costliestFirst([...items, ...rest]), truncated };
    }

    const { skills, truncated } = await ctx.runQuery(api.usage.activity.getSkillBreakdown, { fromDate });
    const items = skills.map(({ skillKey, skillName, ...totals }) => {
        return { ...totals, id: skillKey, name: skillName ?? null };
    });

    return { by, items: costliestFirst(items), truncated };
};

export const readUsage = async (ctx: HttpActionCtx, query: Record<string, string | undefined>, now: number): Promise<Usage> => {
    const parsed = zUsageQuerySchema.safeParse(query);

    if (!parsed.success) {
        throw new PublicApiError("invalid_request", "`by` must be model, project or skill.");
    }

    const { by } = parsed.data;
    const days = parseDays(parsed.data.days, by === "model" ? MAX_MODEL_DAYS : MAX_DAYS);
    const settings = await ctx.runQuery(api.auth.functions.getUserSettings, {});
    // Usage is filed under the day it was in the account's own time zone, wherever the caller is.
    const to = usageDayOf(now, settings?.timezone);
    const from = addDays(to, -(days - 1));
    const [activity, limits, breakdown] = await Promise.all([
        ctx.runQuery(api.usage.activity.getActivityHeatmap, { toDate: to }),
        ctx.runQuery(api.usage.limits.getDailyLimits, {}),
        by === undefined ? null : readBreakdown(ctx, by, days, from),
    ]);
    const inPeriod = activity.days.filter(({ date }) => date >= from);
    const total = { costMicrodollars: 0, replies: 0, tokens: 0 };

    for (const day of inPeriod) {
        total.costMicrodollars += day.costMicrodollars;
        total.replies += day.replies;
        total.tokens += day.tokens;
    }

    return {
        breakdown,
        days: inPeriod,
        from,
        limits: limits.exempt
            ? null
            : limits.limits.map((limit) => {
                  return { ...limit, resetsAt: limit.resetsAt ?? null };
              }),
        to,
        total,
        trackingSince: activity.trackingSince ?? null,
    };
};

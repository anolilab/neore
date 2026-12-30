/** `neore usage`: what the account used over a period, and what is left of today's limits. */
import type { ParsedCommand } from "./args";
import { daysFlag, groupingFlag, UsageError } from "./args";
import { clientFor } from "./client-for";
import type { Context } from "./commands";
import { formatDate, formatTable, oneLine, printJson } from "./render";

interface UsageTotals {
    costMicrodollars: number;
    replies: number;
    tokens: number;
}

/** By model the gateway counts `requests`, which are more than the replies they made. */
interface BreakdownItem extends Omit<UsageTotals, "replies"> {
    id: string | null;
    name: string | null;
    replies?: number;
    requests?: number;
}

interface Usage {
    breakdown: { items: BreakdownItem[]; truncated: boolean } | null;
    days: (UsageTotals & { date: string })[];
    from: string;
    limits: { kind: string; limit: number; remaining: number; resetsAt: number | null }[] | null;
    to: string;
    total: UsageTotals;
}

const formatCost = (microdollars: number): string => {
    const dollars = microdollars / 1_000_000;

    // A cost below a cent keeps two significant digits instead of reading as nothing.
    return dollars > 0 && dollars < 0.01 ? `$${dollars.toPrecision(2)}` : `$${dollars.toFixed(2)}`;
};

const usageTable = (heading: string, rows: ReadonlyArray<Omit<BreakdownItem, "id">>): string =>
    formatTable([
        [heading, heading === "MODEL" ? "REQUESTS" : "REPLIES", "TOKENS", "COST"],
        ...rows.map(({ costMicrodollars, name, replies, requests, tokens }) => [
            oneLine(name ?? "-"),
            String(replies ?? requests ?? 0),
            String(tokens),
            formatCost(costMicrodollars),
        ]),
    ]);

const usage = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    if (args.length > 0) {
        throw new UsageError("`usage` takes no arguments. Run `neore help`.");
    }

    const days = daysFlag(flags);
    const by = groupingFlag(flags);
    const client = await clientFor(context, flags);
    const answer = await client.request<Usage>("GET", "/usage", {
        // Every answer lists its days, so `--by day` needs nothing more from the server.
        query: { by: by === "day" ? undefined : by, days },
    });

    if (flags.json) {
        printJson(context.io, answer);

        return;
    }

    const { breakdown, from, limits, to, total } = answer;
    const sections = [`${from} to ${to}: ${String(total.replies)} replies, ${String(total.tokens)} tokens, ${formatCost(total.costMicrodollars)}\n`];

    if (by === "day" && answer.days.length > 0) {
        sections.push(
            usageTable(
                "DAY",
                answer.days.map((day) => {
                    return { ...day, name: day.date };
                }),
            ),
        );
    }

    if (by && breakdown && breakdown.items.length > 0) {
        sections.push(
            usageTable(
                by.toUpperCase(),
                breakdown.items.map((item) => {
                    return { ...item, name: item.name ?? item.id };
                }),
            ),
        );
    }

    if (limits && limits.length > 0) {
        sections.push(
            formatTable([
                ["DAILY LIMIT", "LEFT", "OF", "RESETS (UTC)"],
                ...limits.map(({ kind, limit, remaining, resetsAt }) => [kind, String(remaining), String(limit), formatDate(resetsAt)]),
            ]),
        );
    }

    context.io.stdout.write(sections.join("\n"));

    if (breakdown?.truncated) {
        context.io.stderr.write("The period held too much to read at once, so its oldest days are left out. Ask for fewer --days.\n");
    }
};

export default usage;

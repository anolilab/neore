/**
 * What the Daily Brief leaves out of its model call. The brief is a per-user job that runs in the person's own space under their own model
 * rules, so a title that names a chat, task or run of an organization must not reach it when that organization limits the models its
 * members may use (`modelListOf`: a list, or a policy that cannot be read). The same rule as an organization's shared knowledge for a run
 * outside it (`knowledge/collections.ts`): an organization with no list is left as it was, and a person with no organization content in the
 * read makes no policy read at all.
 *
 * Titles are placed by the row they came from (a chat's, a task's, a sub-agent run's organization). A notification carries none, so it is
 * placed by the chat its link names; one that names no chat and can carry a subject is left out when the person belongs to an organization
 * that limits models (a membership read made only then), because nothing proves it is theirs alone.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { getMembersByUserId } from "../auth/lib/better-auth-queries";
import { modelListOf, policyOrganizationOf, readRunPolicy } from "../auth/lib/run-settings";
import type { HomeOverview } from "../home/overview";

type ThreadOrganizations = Parameters<typeof policyOrganizationOf>[0];

/** Notification types whose title is never a subject someone wrote: kept when a row cannot be placed. */
const SUBJECTLESS_TYPES: ReadonlySet<string> = new Set(["connector_sign_in", "data_export", "device_paired", "usage_alert"]);

const CHAT_LINK = /^\/chat\/([^/?#]+)/;

/** The chat a notification's link names, if it names one. */
const chatOfLink = (link: string | undefined): string | undefined => CHAT_LINK.exec(link ?? "")?.[1];

export interface BriefOrganizationFilter {
    /** The overview with every item of a withheld organization removed. */
    overview: Pick<HomeOverview, "approvals" | "codingAgents" | "recentThreads" | "reviews" | "runningTasks" | "subAgents">;
    /** The notifications that may be shown. */
    rows: Doc<"notifications">[];
}

export const withholdOrganizationContent = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    overview: BriefOrganizationFilter["overview"],
    rows: Doc<"notifications">[],
): Promise<BriefOrganizationFilter> => {
    const threadIds = new Set<string>([
        ...overview.recentThreads.map((thread) => thread._id),
        ...overview.approvals.map((approval) => approval.threadId),
        ...overview.codingAgents.flatMap((run) => (run.threadId ? [run.threadId] : [])),
        ...overview.subAgents.map((run) => run.parentThreadId),
        ...rows.flatMap((row) => chatOfLink(row.link) ?? []),
    ]);
    const [threads, tasks, subAgentRuns] = await Promise.all([
        Promise.all([...threadIds].map(async (id) => [id, await ctx.db.get("threads", id as Id<"threads">)] as const)),
        Promise.all(
            [...overview.reviews, ...overview.runningTasks].map(async (task) => [task._id, await ctx.db.get("tasks", task._id as Id<"tasks">)] as const),
        ),
        Promise.all(overview.subAgents.map(async (run) => [run._id, await ctx.db.get("subAgentRuns", run._id as Id<"subAgentRuns">)] as const)),
    ]);
    const threadById = new Map<string, ThreadOrganizations>(threads);
    const threadOrganization = (id: string): string | null => policyOrganizationOf(threadById.get(id), null);
    const taskOrganization = new Map(tasks.map(([id, task]) => [id, task?.organizationId ?? null]));
    const runOrganization = new Map(subAgentRuns.map(([id, run]) => [id, run?.organizationId ?? null]));

    // Only an organization some item names is looked up, so a person with none makes no policy read.
    const named = new Set<string>(
        [
            ...[...threadById.keys()].map((id) => threadOrganization(id)),
            ...taskOrganization.values(),
            ...runOrganization.values(),
            ...overview.subAgents.map((run) => threadOrganization(run.parentThreadId)),
        ].filter((id): id is string => id !== null),
    );
    const withheld = new Set<string>();
    const isWithheld = async (organizationId: string): Promise<boolean> => {
        if (!withheld.has(organizationId) && !(await limitsModels(ctx, userId, organizationId))) {
            return false;
        }

        withheld.add(organizationId);

        return true;
    };
    const held = async (organizationId: string | null): Promise<boolean> => organizationId !== null && (await isWithheld(organizationId));

    for (const organizationId of named) {
        await isWithheld(organizationId);
    }

    // A notification with no chat link says nothing of where it came from: it is left out when any organization of the person limits models.
    const unplaced = rows.filter((row) => chatOfLink(row.link) === undefined && !SUBJECTLESS_TYPES.has(row.type));
    let anyOrganizationLimits = withheld.size > 0;

    if (!anyOrganizationLimits && unplaced.length > 0) {
        const memberships = await getMembersByUserId(ctx as never, userId);

        for (const member of memberships) {
            anyOrganizationLimits = (await isWithheld(member.organizationId)) || anyOrganizationLimits;
        }
    }

    const keepItem = async <T>(items: T[], organizationOf: (item: T) => string | null | Promise<string | null>): Promise<T[]> => {
        const kept: T[] = [];

        for (const item of items) {
            if (!(await held(await organizationOf(item)))) {
                kept.push(item);
            }
        }

        return kept;
    };
    const keptRows: Doc<"notifications">[] = [];

    for (const row of rows) {
        const chatId = chatOfLink(row.link);
        const chat = chatId === undefined ? undefined : threadById.get(chatId);

        // A row with no chat, or a chat that cannot be found, cannot be placed: it stays only while no organization of the person limits models.
        const keep = chat ? !(await held(threadOrganization(chatId!))) : !anyOrganizationLimits || (chatId === undefined && SUBJECTLESS_TYPES.has(row.type));

        if (keep) {
            keptRows.push(row);
        }
    }

    return {
        overview: {
            approvals: await keepItem(overview.approvals, (approval) => threadOrganization(approval.threadId)),
            codingAgents: await keepItem(overview.codingAgents, (run) => (run.threadId ? threadOrganization(run.threadId) : null)),
            recentThreads: await keepItem(overview.recentThreads, (thread) => threadOrganization(thread._id)),
            reviews: await keepItem(overview.reviews, (task) => taskOrganization.get(task._id) ?? null),
            runningTasks: await keepItem(overview.runningTasks, (task) => taskOrganization.get(task._id) ?? null),
            subAgents: await keepItem(overview.subAgents, (run) => runOrganization.get(run._id) ?? threadOrganization(run.parentThreadId)),
        },
        rows: keptRows,
    };
};

/** Whether the organization limits the models its members may use: a list, or a policy that cannot be read (the person's own membership decides). */
const limitsModels = async (ctx: Pick<QueryCtx, "db">, userId: string, organizationId: string): Promise<boolean> =>
    modelListOf(await readRunPolicy(ctx, userId, organizationId)).kind !== "none";

/**
 * What the Daily Brief leaves out of its model call. The brief is a per-user job that runs in the person's own space under their own model
 * rules, so a title that names a chat, task or run of an organization must not reach it when that organization limits the models its
 * members may use (`modelListOf`: a list, or a policy that cannot be read). The same rule as an organization's shared knowledge for a run
 * outside it (`knowledge/collections.ts`): an organization with no list is left as it was, and a person with no organization content in the
 * read makes no policy read at all.
 *
 * Titles are placed by the row they came from (a chat's, a task's, a sub-agent run's organization). A notification carries none, so it is
 * placed by the chat its link names. Anything that cannot be placed (a notification that names no chat or a chat that is gone, a coding-agent
 * run with no chat) is left out when the person belongs to an organization that limits models, a membership read made only then, because
 * nothing proves it is theirs alone. Each organization's policy is read once per brief.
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
    // A task saved by a sign-in the server could not place is not known to be personal: it is left out like any item that cannot be placed.
    const taskUnplaced = new Set(tasks.flatMap(([id, task]) => (task?.organizationUnknown === true && !task.organizationId ? [id] : [])));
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
    // One verdict per organization, whichever way it falls: each is two primary reads.
    const verdicts = new Map<string, boolean>();
    const isWithheld = async (organizationId: string): Promise<boolean> => {
        let verdict = verdicts.get(organizationId);

        if (verdict === undefined) {
            verdict = await limitsModels(ctx, userId, organizationId);
            verdicts.set(organizationId, verdict);
        }

        return verdict;
    };
    const held = async (organizationId: string | null): Promise<boolean> => organizationId !== null && (await isWithheld(organizationId));

    for (const organizationId of named) {
        await isWithheld(organizationId);
    }

    // Whether any organization of the person limits models, for the items that cannot be placed. The memberships are read only then, and
    // only when no organization named so far already answered yes.
    let limitsAnywhere: boolean | undefined;
    const anyOrganizationLimits = async (): Promise<boolean> => {
        if (limitsAnywhere === undefined) {
            limitsAnywhere = [...verdicts.values()].includes(true);

            if (!limitsAnywhere) {
                const memberships = await getMembersByUserId(ctx as never, userId);

                for (const member of memberships) {
                    limitsAnywhere = (await isWithheld(member.organizationId)) || limitsAnywhere;
                }
            }
        }

        return limitsAnywhere;
    };
    const keepItem = async <T>(items: T[], organizationOf: (item: T) => string | null | Promise<string | null>): Promise<T[]> => {
        const kept: T[] = [];

        for (const item of items) {
            if (!(await held(await organizationOf(item)))) {
                kept.push(item);
            }
        }

        return kept;
    };
    const keepTasks = async <T extends { _id: string }>(items: T[]): Promise<T[]> => {
        const kept: T[] = [];

        for (const task of items) {
            if (taskUnplaced.has(task._id) ? !(await anyOrganizationLimits()) : !(await held(taskOrganization.get(task._id) ?? null))) {
                kept.push(task);
            }
        }

        return kept;
    };
    const keptRows: Doc<"notifications">[] = [];

    for (const row of rows) {
        const chatId = chatOfLink(row.link);
        const chat = chatId === undefined ? undefined : threadById.get(chatId);

        // A row with no chat, or a chat that cannot be found (deleted, or not on this shard), cannot be placed: it stays only while no
        // organization of the person limits models. A row that names no subject at all (an export, a device) is kept.
        let keep: boolean;

        if (chat) {
            keep = !(await held(threadOrganization(chatId!)));
        } else if (chatId === undefined && SUBJECTLESS_TYPES.has(row.type)) {
            keep = true;
        } else {
            keep = !(await anyOrganizationLimits());
        }

        if (keep) {
            keptRows.push(row);
        }
    }

    // A coding-agent run names its chat or nothing else: one with no chat, or whose chat cannot be found, is placed the same way.
    const codingAgents: BriefOrganizationFilter["overview"]["codingAgents"] = [];

    for (const run of overview.codingAgents) {
        const chat = run.threadId ? threadById.get(run.threadId) : undefined;

        if (chat ? !(await held(threadOrganization(run.threadId!))) : !(await anyOrganizationLimits())) {
            codingAgents.push(run);
        }
    }

    return {
        overview: {
            approvals: await keepItem(overview.approvals, (approval) => threadOrganization(approval.threadId)),
            codingAgents,
            recentThreads: await keepItem(overview.recentThreads, (thread) => threadOrganization(thread._id)),
            reviews: await keepTasks(overview.reviews),
            runningTasks: await keepTasks(overview.runningTasks),
            subAgents: await keepItem(overview.subAgents, (run) => runOrganization.get(run._id) ?? threadOrganization(run.parentThreadId)),
        },
        rows: keptRows,
    };
};

/** Whether the organization limits the models its members may use: a list, or a policy that cannot be read (the person's own membership decides). */
const limitsModels = async (ctx: Pick<QueryCtx, "db">, userId: string, organizationId: string): Promise<boolean> =>
    modelListOf(await readRunPolicy(ctx, userId, organizationId)).kind !== "none";

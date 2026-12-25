import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { policyOrganizationOf } from "../auth/lib/run-settings";

/** Organization chats of one person read to place their memories; past it each remaining chat is read by its id. */
const ORGANIZATION_THREADS_READ = 1000;

/**
 * Which of `threadIds` (the source chats of a person's memories) belong to an organization. A memory learned in such a chat is that
 * organization's content (`organization-scope.ts`), so a job that sends memories to the person's own model (reflection) leaves it out.
 * Only a row saved before the organization was stamped on it (`memories.organizationId`) needs this: a newer row names its own. A
 * person with no organization chat costs one indexed read. A chat that is gone has no organization to place it by and is not withheld.
 */
export const threadsOfOrganizations = async (ctx: Pick<QueryCtx, "db">, userId: string, threadIds: ReadonlyArray<string>): Promise<ReadonlySet<string>> => {
    if (threadIds.length === 0) {
        return new Set();
    }

    const filed = await ctx.db
        .query("threads")
        .withIndex("by_user_and_organization", (q) => q.eq("userId", userId).gt("organizationId", ""))
        .take(ORGANIZATION_THREADS_READ);

    if (filed.length === 0) {
        return new Set();
    }

    const organizationOf = new Map<string, string>(
        filed.flatMap((thread) => (thread.organizationId ? [[thread._id as string, thread.organizationId] as const] : [])),
    );

    // A person with more organization chats than one read holds: the chats not found there are read one by one, so none goes unplaced.
    if (filed.length === ORGANIZATION_THREADS_READ) {
        for (const id of threadIds) {
            if (organizationOf.has(id)) {
                continue;
            }

            const organizationId = policyOrganizationOf(await ctx.db.get("threads", id as Id<"threads">), null);

            if (organizationId !== null) {
                organizationOf.set(id, organizationId);
            }
        }
    }

    return new Set(threadIds.filter((id) => organizationOf.has(id)));
};

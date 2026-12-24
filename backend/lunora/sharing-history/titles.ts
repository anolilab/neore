/**
 * The current title of each item in a history page, for the viewer who can still read it; any other item has no title here, and the
 * view names only its kind. A history row never holds a title itself.
 *
 * A chat: the viewer's own, one shared with them by invitation, or one shared with the organization they work in. A skill: one
 * `canReadSkill` admits. Rule files: the title of their project, where the viewer can read the project.
 *
 * Grants, share rows and memberships are read on the primary, as the history rows are: a row saying access ended must not come with
 * the title a lagging replica would still grant. An organization share is judged as the shared list judges it (`agent/shared-lists.ts`):
 * from the row and the memberships, not the marker on the owner's shard, so a row left by a failed or superseded share can still name
 * a title its organization was shown, until the sweep removes it.
 */
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isTombstonedGrant } from "../agent/live-grant";
import { membershipAdmitsShare, memberships } from "../agent/org-share-read";
import { findShareCards } from "../agent/share-card";
import { hasThreadReadAccess } from "../agent/thread-read-access";
import { storedRows } from "../lib/stored-row";
import { readableProjectGrants } from "../projects/functions";
import { canReadSkill } from "../skills/access";

type Reader = Pick<QueryCtx, "db">;

interface Viewer {
    activeOrganizationId: string | undefined;
    now: number;
    userId: string;
}

/**
 * A `.global()` skill row is charged whole and its instructions can be large, so a page names at most this many skills, and stops
 * early once the rows read this far. Past either, a row says only that it is about a skill.
 */
const SKILL_TITLES_PER_PAGE = 10;
const SKILL_TITLE_READ_BYTES = 4_000_000;

const readableChatTitles = async (ctx: Reader, viewer: Viewer, threadIds: ReadonlyArray<Id<"threads">>): Promise<Map<string, string>> => {
    const titles = new Map<string, string>();
    const ids = [...new Set(threadIds)];

    if (ids.length === 0) {
        return titles;
    }

    const { activeOrganizationId: organizationId, now, userId } = viewer;
    const { page: own } = await ctx.db.threads.findMany({ limit: ids.length, where: { _id: { in: ids }, userId } });

    for (const thread of own) {
        // A locked chat's title is behind its passcode.
        if (thread.title && (thread.lockedAt === undefined || thread.lockedAt === null)) {
            titles.set(thread._id, thread.title);
        }
    }

    const ownIds = new Set<string>(own.map((thread) => thread._id));
    const others = ids.filter((id) => !ownIds.has(id));

    if (others.length === 0) {
        return titles;
    }

    const readable = new Set<Id<"threads">>();
    const { page: grants } = await ctx.db.threadAccess.findMany({
        consistency: "primary",
        limit: others.length * 2,
        where: { threadId: { in: others }, userId },
    });

    for (const grant of storedRows(grants)) {
        if (!isTombstonedGrant(grant) && hasThreadReadAccess({ access: grant, now, thread: { userId: grant.ownerId }, userId })) {
            readable.add(grant.threadId);
        }
    }

    if (organizationId !== undefined) {
        const { page: shares } = await ctx.db.threadShares.findMany({
            consistency: "primary",
            limit: others.length * 2,
            where: { organizationId, threadId: { in: others } },
        });

        if (shares.length > 0) {
            const { callerIsMember, ownerJoinedAt } = await memberships(
                ctx,
                organizationId,
                userId,
                shares.map((share) => share.ownerId),
                { primary: true },
            );

            for (const share of shares) {
                if (membershipAdmitsShare({ callerIsMember, ownerJoinedAt: ownerJoinedAt.get(share.ownerId) }, share.orgSharedAt)) {
                    readable.add(share.threadId);
                }
            }
        }
    }

    const cards = await findShareCards(ctx, [...readable]);

    for (const [threadId, card] of cards) {
        if (card.title) {
            titles.set(threadId, card.title);
        }
    }

    return titles;
};

const readableSkillTitles = async (ctx: Reader, viewer: Viewer, skillIds: ReadonlyArray<Id<"skills">>): Promise<Map<string, string>> => {
    const titles = new Map<string, string>();
    let read = 0;

    for (const skillId of [...new Set(skillIds)].slice(0, SKILL_TITLES_PER_PAGE)) {
        if (read >= SKILL_TITLE_READ_BYTES) {
            break;
        }

        const skill = await ctx.db.skills.findFirst({ where: { _id: skillId } });

        if (skill) {
            read += JSON.stringify(skill).length;

            if (canReadSkill(skill, { organizationId: viewer.activeOrganizationId, userId: viewer.userId })) {
                titles.set(skillId, skill.name);
            }
        }
    }

    return titles;
};

/** Item id to title, for the items of `rows` the viewer can read. */
export const readableItemTitles = async (
    ctx: QueryCtx,
    viewer: Viewer,
    rows: ReadonlyArray<{ itemId: string; itemKind: "ruleFile" | "skill" | "thread" }>,
): Promise<Map<string, string>> => {
    const idsOf = <T extends string>(kind: (typeof rows)[number]["itemKind"]): T[] => rows.filter((row) => row.itemKind === kind).map((row) => row.itemId as T);
    const titles = await readableChatTitles(ctx, viewer, idsOf<Id<"threads">>("thread"));
    const skillTitles = await readableSkillTitles(ctx, viewer, idsOf<Id<"skills">>("skill"));
    const projectIds = [...new Set(idsOf<Id<"projects">>("ruleFile"))];
    const projects = await readableProjectGrants(ctx, projectIds, viewer.userId, { primary: true });

    for (const [skillId, title] of skillTitles) {
        titles.set(skillId, title);
    }

    for (const [projectId, grant] of projects) {
        titles.set(projectId, grant.title);
    }

    return titles;
};

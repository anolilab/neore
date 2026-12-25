/**
 * The organization a memory belongs to (`memories.organizationId`).
 *
 * A memory learned in a chat of an organization carries it and is used only inside it: in a run in that organization, by a
 * person who is still a member. A memory with none is the person's own and is usable in every chat, an organization's included.
 * The organization is stamped by the server from the space the run resolved (`policyOrganizationOf`: the chat's own, else the
 * one the run started in), never taken from a client's arguments.
 *
 * Two modes, as `includeUserWide` is for a bot's rows:
 *  - a READ takes the person's own rows plus the run's organization's (`readableInOrganization`);
 *  - a WRITE (a match, a confirmation, a revision, a supersession, a merge) takes exactly the rows of the fact's own organization
 *    (`sameOrganization`), so an organization chat never rewords a personal row or puts its quote on one, and a personal fact
 *    never touches an organization's.
 * The organization is not part of the scope pair (`botId`, `projectId`) or of a vector's `memory_scope` key: it is checked after
 * a row resolves, the way `topScopedHits` already is.
 */
import { v } from "lunorash/server";

/** The organization a row was learned in; `null` = the person's own. */
export const rowOrganization = (row: { organizationId?: string | null }): string | null => row.organizationId ?? null;

/** Whether a run in `organizationId` (`null`, `undefined`: the person's own space) may read the row: a personal row, or one of that organization. */
export const readableInOrganization = (row: { organizationId?: string | null }, organizationId: string | null | undefined): boolean => {
    const own = rowOrganization(row);

    return own === null || own === (organizationId ?? null);
};

/** Whether a fact learned in `organizationId` and the row belong to the same organization (both personal counts): the only rows a write may touch. */
export const sameOrganization = (row: { organizationId?: string | null }, organizationId: string | null | undefined): boolean =>
    rowOrganization(row) === (organizationId ?? null);

/** What a query reads of the organization: the run's, and whether only its own rows count (a write) or the person's own beside them (a read). */
export interface OrganizationReach {
    organizationId?: string | null;
    /** Only the rows of `organizationId` (none: only the person's own): the rows a write may match. */
    organizationOnly?: boolean;
}

/** Whether the row is within `reach`. An unset reach is the person's own rows alone: a caller that names no organization never reads one's. */
export const inOrganizationReach = (row: { organizationId?: string | null }, reach: OrganizationReach): boolean =>
    reach.organizationOnly === true ? sameOrganization(row, reach.organizationId) : readableInOrganization(row, reach.organizationId);

/** The argument shape every query that reads memory for a run takes (spread into its `.input({ ... })`). */
export const vOrganizationReach = {
    /** The organization the run is in and the person is still a member of (`memoryOrganizationOf`); unset reads the person's own rows alone. */
    organizationId: v.optional(v.string()),
    /** A write's read: only the rows of that organization (or only the person's own), never the two together. */
    organizationOnly: v.optional(v.boolean()),
};

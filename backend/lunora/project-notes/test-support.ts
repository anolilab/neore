/**
 * Fixtures shared by the team notes' tests: an organization project with one member at each level, built straight in the
 * harness's tables (no procedure), and plain readers of what the tables hold.
 */
import type { lunoraTest } from "@lunora/testing";

export type Harness = ReturnType<typeof lunoraTest>;

export const OWNER = "user-owner";
export const EDITOR = "user-editor";
export const SUGGESTER = "user-suggester";
export const READER = "user-reader";
export const HIDDEN = "user-hidden";
export const PLAIN = "user-plain";
export const STRANGER = "user-stranger";
export const OUTSIDER = "user-outsider";
export const ORG = "org-1";
export const OTHER_ORG = "org-2";

export const insertRow = async (harness: Harness, table: string, fields: Record<string, unknown>): Promise<string> =>
    (await harness.run((async (ctx: any) => await ctx.db.insert(table, fields)) as never)) as string;

/** A member row of `organizationId`; returns its id, which a grant binds to. */
export const addMember = async (harness: Harness, userId: string, organizationId = ORG): Promise<string> =>
    await insertRow(harness, "member", { createdAt: 1, organizationId, role: "member", userId });

export const removeMember = async (harness: Harness, memberId: string): Promise<void> => {
    await harness.run((async (ctx: any) => await ctx.db.delete("member", memberId)) as never);
};

export const makeProject = async (harness: Harness, fields: Record<string, unknown> = {}): Promise<string> =>
    await insertRow(harness, "projects", { createdAt: 0, organizationId: ORG, title: "p", userId: OWNER, ...fields });

/** The state row that turns a project's notes on. */
export const turnOn = async (harness: Harness, projectId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await insertRow(harness, "projectNoteState", {
        defaultLevel: "read",
        enabled: true,
        organizationId: ORG,
        ownerId: OWNER,
        projectId,
        revision: 0,
        ...fields,
    });

export const grant = async (
    harness: Harness,
    projectId: string,
    userId: string,
    memberId: string,
    level: string,
    fields: Record<string, unknown> = {},
): Promise<string> =>
    await insertRow(harness, "projectNoteGrants", { level, memberId, organizationId: ORG, ownerId: OWNER, projectId, updatedAt: 1, userId, ...fields });

/** A stored note, active unless said otherwise. */
export const seedNote = async (harness: Harness, projectId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await insertRow(harness, "projectNotes", {
        authorId: OWNER,
        body: "We use pnpm.",
        createdAt: 1,
        kind: "note",
        organizationId: ORG,
        ownerId: OWNER,
        projectId,
        status: "active",
        title: "Package manager",
        updatedAt: 1,
        ...fields,
    });

/** A project with notes on, an owner, and a member at each level; ids of the members' rows by user. */
export const world = async (harness: Harness) => {
    const projectId = await makeProject(harness);
    const stateId = await turnOn(harness, projectId);
    const members: Record<string, string> = {};

    for (const userId of [EDITOR, SUGGESTER, READER, HIDDEN, PLAIN]) {
        members[userId] = await addMember(harness, userId);
    }

    await grant(harness, projectId, EDITOR, members[EDITOR]!, "edit");
    await grant(harness, projectId, SUGGESTER, members[SUGGESTER]!, "suggest");
    await grant(harness, projectId, READER, members[READER]!, "read");
    await grant(harness, projectId, HIDDEN, members[HIDDEN]!, "hidden");
    await addMember(harness, OUTSIDER, OTHER_ORG);

    return { members, projectId, stateId };
};

export const rowsOf = async (harness: Harness, table: string, where: Record<string, unknown> = {}): Promise<Record<string, any>[]> =>
    (await harness.run((async (ctx: any) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page;
    }) as never)) as Record<string, any>[];

export const rowById = async (harness: Harness, table: string, id: string): Promise<Record<string, any> | null> =>
    (await harness.run((async (ctx: any) => await ctx.db[table].findFirst({ where: { _id: id } })) as never)) as Record<string, any> | null;

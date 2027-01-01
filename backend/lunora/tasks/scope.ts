/**
 * A task's own limits on its runs (`tasks.scope`): the tools, files and skills they may use. Each list only narrows what a run would get
 * anyway, so the organization's cap, the unattended-tool rules and project access still decide first. An absent list limits nothing; a
 * list keeps only what it names, so an empty one, or one whose entries are all gone, keeps nothing.
 *
 * A run reads the limits from the task row, by the chain it belongs to (`chainSource`, `task:<id>`): the task's own rounds and repairs,
 * every sub-agent under them, and a sub-agent resumed after an approval all read the same row, as it is now. A read that fails throws,
 * and the caller then gives nothing.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { getMembersByUserId } from "../auth/lib/better-auth-queries";
import { normalizeBotToolSelection } from "../bots/tool-selectors";
import { SANDBOX_TOOLS } from "../chat/lib/tool-builder";
import { ToolName } from "../chat/tools";
import { PUBLIC_LOOKUP_TOOLS } from "../sub-agents/logic";
import { canReadCollection } from "../knowledge/scope";
import { MAX_LENGTH } from "../lib/validators";
import type { SkillAccessSubject } from "../skills/access";
import { canReadSkill } from "../skills/access";
import type { vTaskScope } from "./validators";

export type TaskScope = Infer<typeof vTaskScope>;

/** At most this many entries in each of a task's file and skill lists. */
export const TASK_SCOPE_MAX_ENTRIES = 100;

const unique = <T>(list: ReadonlyArray<T>, label: string): T[] => {
    const entries = [...new Set(list)];

    if (entries.length > TASK_SCOPE_MAX_ENTRIES) {
        throw new LunoraError("BAD_REQUEST", `A task can name at most ${String(TASK_SCOPE_MAX_ENTRIES)} ${label}`);
    }

    return entries;
};

/** Refuses the first id that `isUsable` turns down, unless the task named it already: an entry that went away later is kept, and reaches nothing. */
const assertUsable = async <T extends string>(
    ids: ReadonlyArray<T>,
    saved: ReadonlyArray<string> | undefined,
    isUsable: (id: T) => Promise<boolean>,
    message: string,
): Promise<void> => {
    for (const id of ids) {
        if (!saved?.includes(id) && !(await isUsable(id))) {
            throw new LunoraError("NOT_FOUND", message);
        }
    }
};

const normalizeFiles = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    files: NonNullable<TaskScope["files"]>,
    saved: TaskScope["files"],
): Promise<NonNullable<TaskScope["files"]>> => {
    const collectionIds = unique(files.collectionIds, "collections");
    const fileIds = unique(files.fileIds, "files");
    const memberships = collectionIds.length > 0 ? await getMembersByUserId(ctx as never, userId) : [];
    const organizationIds = new Set(memberships.map((member) => member.organizationId));

    await assertUsable(
        fileIds,
        saved?.fileIds,
        async (id) => {
            const file = await ctx.db.get("knowledgeFiles", id);

            return file?.userId === userId;
        },
        "A file was not found",
    );
    await assertUsable(
        collectionIds,
        saved?.collectionIds,
        async (id) => {
            const collection = await ctx.db.knowledgeCollections.findFirst({ where: { _id: id } });

            return collection !== null && canReadCollection(collection, userId, organizationIds);
        },
        "A collection was not found",
    );

    // Not checked against the project: the names are only ever matched with the files the run's project has.
    return { collectionIds, fileIds, ruleFileIds: unique(files.ruleFileIds, "project files") };
};

/** The limits to store: checked, de-duplicated, and `undefined` when they limit nothing. `builtIns`: every built-in tool's name. */
export const normalizeTaskScope = async (
    ctx: MutationCtx,
    subject: SkillAccessSubject,
    scope: TaskScope | undefined,
    saved: TaskScope | undefined,
    builtIns: ReadonlySet<string>,
): Promise<TaskScope | undefined> => {
    if (scope === undefined || (scope.files === undefined && scope.skillIds === undefined && scope.tools === undefined)) {
        return undefined;
    }

    const normalized: TaskScope = {};

    if (scope.tools !== undefined) {
        // A tool that was named before and is gone now is kept, as a file is; only a new name must exist.
        const known = new Set([...builtIns, ...(saved?.tools ?? [])]);
        const checked = normalizeBotToolSelection({ allow: scope.tools, exclude: [] }, known);

        if ("error" in checked) {
            throw new LunoraError("BAD_REQUEST", checked.error);
        }

        normalized.tools = checked.selection?.allow ?? [];
    }

    if (scope.files !== undefined) {
        normalized.files = await normalizeFiles(ctx, subject.userId, scope.files, saved?.files);
    }

    if (scope.skillIds !== undefined) {
        const skillIds = unique(scope.skillIds, "skills");

        await assertUsable(
            skillIds,
            saved?.skillIds,
            async (id) => {
                const skill = await ctx.db.skills.findFirst({ where: { _id: id } });

                return skill !== null && canReadSkill(skill, subject);
            },
            "A skill was not found",
        );

        normalized.skillIds = skillIds;
    }

    return normalized;
};

const requireTaskOf = async (ctx: Pick<QueryCtx, "db">, taskId: string, userId: string): Promise<Doc<"tasks">> => {
    const id = ctx.db.normalizeId("tasks", taskId);
    const task = id ? await ctx.db.get("tasks", id as Id<"tasks">) : null;

    if (task?.userId !== userId) {
        throw new Error("The task of a run could not be read.");
    }

    return task;
};

/**
 * What no run of a task that checks first ("check first", `tasks/precheck.ts`) gets, whatever its permissions and scope say: text of a page
 * or of another person's chat is in its prompt or its thread, nobody is there to approve a call, and each of these runs commands.
 * `codeExecution` shares the shell's sandbox.
 */
const WITHHELD_WHEN_CHECKING: ReadonlyArray<string> = [...SANDBOX_TOOLS, ToolName.CodeExecution, ToolName.DelegateToCodingAgent];

/** The tools and skills a run of the task may use, as selectors and ids; an absent list limits nothing. `withheld` names tools it never gets. */
export const getTaskRunLimits = internalQuery
    .input({ taskId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ skillIds: v.optional(v.array(v.string())), tools: v.optional(v.array(v.string())), withheld: v.optional(v.array(v.string())) }))
    .query(async ({ args: { taskId, userId }, ctx }) => {
        const { fromComputer, lastRunThreadId, precheck, precheckThreadId, runDestination, scope } = await requireTaskOf(ctx, taskId, userId);
        // The text of a task a coding agent on a computer set up is not the person's: with no tools named it has the lookups it was made with, never every tool.
        const tools = scope?.tools ?? (fromComputer ? [...PUBLIC_LOOKUP_TOOLS] : undefined);
        // A check that was removed leaves its text in the chat the task goes on in.
        const goesOnInQuotingChat =
            precheckThreadId !== undefined && precheckThreadId === lastRunThreadId && runDestination !== undefined && runDestination !== "new_thread";

        return {
            ...(scope?.skillIds && { skillIds: scope.skillIds }),
            ...(tools && { tools }),
            ...((precheck || goesOnInQuotingChat) && { withheld: [...WITHHELD_WHEN_CHECKING] }),
        };
    });

/**
 * The knowledge files and collections a run of the task may search, or `null` when it is not limited: the files it names, and those of its
 * owner's collections as they are now (the knowledge quota bounds that read). A collection someone else shares is searched on its owner's
 * shard, and only when the task's project has it attached, as without the limit: naming it here does not attach it.
 */
export const getTaskKnowledgeLimits = internalQuery
    .input({ taskId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ collectionIds: v.array(v.string()), fileIds: v.array(v.string()) })))
    .query(async ({ args: { taskId, userId }, ctx }) => {
        const { scope } = await requireTaskOf(ctx, taskId, userId);

        if (!scope?.files) {
            return null;
        }

        const { collectionIds, fileIds } = scope.files;
        const members = await Promise.all(
            collectionIds.map(
                async (collectionId) =>
                    await ctx.db
                        .query("knowledgeFiles")
                        .withIndex("by_userId_collectionId", (q) => q.eq("userId", userId).eq("collectionId", collectionId))
                        .collect(),
            ),
        );

        return { collectionIds, fileIds: [...new Set([...fileIds, ...members.flat().map((file) => file._id as string)])] };
    });

/**
 * What a chat run may show of the owner's learned procedures (`learnedSkills`): the list it puts in its prompt and the one
 * procedure's steps its `procedure_read` tool reads. Both take the scopes the run reads (the user's own, its bot's, its
 * project's), each a whole `{ botId, projectId }` pair. The rows are text the assistant wrote, so a run shows them as notes.
 * They reach a run only in a chat that is the owner's alone, by memory's rule (`pastChatsRefusal`, which
 * `chat/memory-chat.ts` reads too): a locked chat is still theirs, a shared, public or background-run chat is not.
 */
import { v } from "lunorash/server";

import { internalMutation, internalQuery } from "../_generated/server";
import { readThreadSetting } from "../auth/lib/run-settings";
import { pastChatsRefusal } from "../chat/lib/private-chat";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { sameScope, type ScopePair } from "../memory/retrieve-ranking";

/** Procedures one run lists: its prompt carries a line for each. */
export const MAX_RUN_PROCEDURES = 10;
/** The scopes one run reads: the user's own, a bot's and a project's. */
const MAX_RUN_SCOPES = 3;

/** The scopes a run may read, each pair once: one naming both a bot and a project is no scope any row has (`saveLearnedSkill`). */
const readableScopes = (scopes: ReadonlyArray<ScopePair>): ScopePair[] => {
    const seen = new Set<string>();
    const kept: ScopePair[] = [];

    for (const scope of scopes) {
        const key = `${scope.botId ?? ""}|${scope.projectId ?? ""}`;

        if ((scope.botId === null || scope.projectId === null) && !seen.has(key)) {
            seen.add(key);
            kept.push(scope);
        }
    }

    // Capped after the skipped ones are gone, so a valid pair behind one is not lost.
    return kept.slice(0, MAX_RUN_SCOPES);
};

/** The procedures a run lists, most recently used first, without their steps. */
export const listRunProcedures = internalQuery
    .input({
        scopes: v.array(v.object({ botId: v.union(v.id("bots"), v.null()), projectId: v.union(v.id("projects"), v.null()) })),
        userId: v.string().max(MAX_LENGTH.short),
    })
    // `editedByImpersonator`: edited from a sign-in not the owner's own, so the list holds words not theirs (`learned-procedures-by-others`).
    .output(v.array(v.object({ _id: v.id("learnedSkills"), editedByImpersonator: v.optional(v.literal(true)), title: v.string(), whenToUse: v.string() })))
    .query(async ({ args, ctx }) => {
        const perScope = await Promise.all(
            readableScopes(args.scopes).map(
                async ({ botId, projectId }) =>
                    await ctx.db
                        .query("learnedSkills")
                        .withIndex("by_userId_scope_lastUsed", (q) =>
                            q.eq("userId", args.userId).eq("botId", botId).eq("projectId", projectId).eq("status", "active"),
                        )
                        .order("desc")
                        .take(MAX_RUN_PROCEDURES),
            ),
        );

        return perScope
            .flat()
            .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt)
            .slice(0, MAX_RUN_PROCEDURES)
            .map((row) => {
                return { _id: row._id, ...(row.editedByImpersonator && { editedByImpersonator: true as const }), title: row.title, whenToUse: row.whenToUse };
            });
    });

/**
 * Reads one procedure's steps for a run in `threadId`: the row is the user's, active, of one of the run's scopes, and the chat
 * is still the owner's alone. A missing row, another user's, an archived one and one of another scope all answer `not_found`,
 * so the answer tells nothing of rows the run cannot read; `background_run` (a sub-agent's or worker's chat) is `not_private`;
 * learned procedures or memory turned off since the run listed them is `off`.
 * A read writes nothing: the use is noted after it (`noteRunProcedureUse`), so a failed note never fails the read.
 */
export const readRunProcedure = internalQuery
    .input({
        organizationId: v.optional(v.string()),
        procedureId: v.id("learnedSkills"),
        scopes: v.array(v.object({ botId: v.union(v.id("bots"), v.null()), projectId: v.union(v.id("projects"), v.null()) })),
        threadId: v.id("threads"),
        userId: v.string().max(MAX_LENGTH.short),
    })
    .output(
        v.union(
            // `byOthers`: edited from a sign-in not the owner's own (`editedByImpersonator`); the tool marks the chat before it hands the steps on.
            v.object({ byOthers: v.boolean(), ok: v.literal(true), steps: v.string(), title: v.string() }),
            v.object({ ok: v.literal(false), reason: v.union(v.literal("not_found"), v.literal("not_private"), v.literal("off")) }),
        ),
    )
    .query(async ({ args, ctx }) => {
        // The chat first: in one that is not the owner's alone nothing is read, whatever the row.
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        if ((await pastChatsRefusal(ctx, await ctx.db.get("threads", args.threadId), args.userId, Date.now())) !== undefined) {
            return { ok: false as const, reason: "not_private" as const };
        }

        // Both opt-ins, read again: either turned off since the run listed its procedures reads nothing.
        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .unique();

        const memoryOn = await readThreadSetting(ctx, args.userId, args.threadId, args.organizationId, "memoryEnabled", settings?.memoryEnabled);

        if (settings?.learnedSkillsEnabled !== true || memoryOn !== true) {
            return { ok: false as const, reason: "off" as const };
        }

        const row = await ctx.db.get("learnedSkills", args.procedureId);
        const scopes = readableScopes(args.scopes);

        if (!row || row.userId !== args.userId || row.status !== "active" || scopes.every((scope) => !sameScope(row, scope))) {
            return { ok: false as const, reason: "not_found" as const };
        }

        return { byOthers: row.editedByImpersonator === true, ok: true as const, steps: row.steps, title: row.title };
    });

/**
 * Notes that a run read a procedure: recency and use count keep it from the cap's eviction. Only the user's own active row
 * is touched. Called after the read, its failure is the caller's to swallow; nothing here catches inside the write.
 */
export const noteRunProcedureUse = internalMutation
    .input({ procedureId: v.id("learnedSkills"), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.get("learnedSkills", args.procedureId);

        if (row && row.userId === args.userId && row.status === "active") {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            await patchRow(ctx.db, "learnedSkills", row, { lastUsedAt: Date.now(), useCount: row.useCount + 1 });
        }

        return null;
    });

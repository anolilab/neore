/**
 * What the agents of one message changed, to be set side by side: what each reply already recorded of its turn (`lib/changes.ts`), so nothing is asked of the
 * computer, and a chat whose worktree is gone says it as before. The patches are not here: the client reads the one it opens (`chat/agent-patch.ts`).
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { leafRowOf } from "../agent/agent-switch";
import { walkPath } from "../agent/branch-rows";
import { authQuery, rateLimit } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { readHostChanges } from "./lib/changes";
import { runOf } from "./lib/run";
import { currentModelOf } from "./lib/start-model";

/** Stored bytes read for all chats of a run, below the 32 MiB a transaction may read: a reply carries its patch. */
const READ_BYTES = 20 * 1024 * 1024;

/** The rows of one chat that are read, from its newest one back, and the files its turns may list together. */
const CHAT_ROWS = 200;
const CHAT_FILES = 2000;

const vTurn = v.object({
    files: v.array(v.object({ added: v.number(), path: v.string(), recorded: v.optional(v.literal(true)), removed: v.number() })),
    /** Whether the reply kept its patch, which `getAgentPatch` gives for `messageId`. */
    hasPatch: v.boolean(),
    messageId: v.string(),
});

type Turn = Infer<typeof vTurn>;

const turnOf = (row: Doc<"messages">): Turn | undefined => {
    const changes = (row.message as { role?: unknown } | undefined)?.role === "assistant" ? readHostChanges(row.providerMetadata) : undefined;

    return changes && { files: changes.files, hasPatch: typeof changes.patch === "string", messageId: String(row._id) };
};

/** The turns of one chat that changed files, oldest first, on the branch the person sees; `hasOlder` when there may be more before them. */
const turnsOf = async (ctx: QueryCtx, thread: Doc<"threads">, bytes: number): Promise<{ hasOlder?: true; turns: Turn[] }> => {
    const leaf = await leafRowOf(ctx, thread);

    if (leaf === null) {
        return { turns: [] };
    }

    const { next, rows } = await walkPath(ctx, thread._id, leaf, { limit: CHAT_ROWS, meter: { limit: bytes, used: 0 } });
    const turns: Turn[] = [];
    let files = 0;

    for (const row of rows) {
        const turn = turnOf(row);

        if (turn !== undefined) {
            files += turn.files.length;

            if (files > CHAT_FILES) {
                return { hasOlder: true, turns: turns.toReversed() };
            }

            turns.push(turn);
        }
    }

    return { ...(next !== null && { hasOlder: true as const }), turns: turns.toReversed() };
};

/** For a chat that is one of several one message was sent to: what each of them recorded, in the order they were started. Nothing for any other chat. */
export const getRunChanges = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .use(rateLimit("library/read"))
    .output(
        v.array(
            v.object({
                agentLabel: v.string(),
                /** Older turns were not read. */
                hasOlder: v.optional(v.literal(true)),
                /** Its files are what the person locked it for: nothing of them is said. */
                isLocked: v.optional(v.literal(true)),
                modelName: v.optional(v.string()),
                threadId: v.string(),
                turns: v.array(vTurn),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const run = await runOf(ctx, ctx.user.userId, args.threadId);
        const chats = run?.chats ?? [];

        return await Promise.all(
            chats.map(async ({ session, thread }) => {
                const model = currentModelOf(session);

                return {
                    agentLabel: session.agentLabel,
                    ...(model !== undefined && { modelName: model.name }),
                    threadId: String(thread._id),
                    ...(isThreadLocked(thread) ? { isLocked: true as const, turns: [] } : await turnsOf(ctx, thread, READ_BYTES / chats.length)),
                };
            }),
        );
    });

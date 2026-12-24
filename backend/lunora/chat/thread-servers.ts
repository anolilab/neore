/**
 * The servers a person turned off for one chat (`threads.disabledConnectors`).
 *
 * The list is the OWNER's setting on their chat: `setThreadServerOff` is owner-only, and a run in the chat (the owner's, a
 * collaborator's, a sub-agent's) leaves those servers out, whoever runs it and from whichever client. It only narrows, and is read where
 * a run's tools are built (`chat/lib/run-thread-off.ts`), before any server is connected or any token is obtained or refreshed.
 */
import { LunoraError, v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { setThreadOffServers } from "../agent/table-writes";
import { requireOwnedThreadIgnoringLock } from "../agent/thread-read-access";
import { authMutation, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { readRunLeadThread } from "../projects/run-project";
import { MAX_THREAD_OFF_NAME, MAX_THREAD_OFF_SERVERS, THREAD_OFF_FULL, threadOffEntry } from "./lib/thread-server-off";

/**
 * Turns one connected app (by its slug) or one saved server (by its name) off for a chat, or back on. Owner only; refused while
 * impersonating, because the list decides which of the person's accounts a run may use. Adding an entry that is already there, or
 * removing one that is not, writes nothing. Counts only are logged: a server's name is the person's.
 */
export const setThreadServerOff = authMutation
    .use(rateLimit("chat/update"))
    .input({
        kind: v.union(v.literal("connector"), v.literal("server")),
        // The name is the person's own: kept out of the request log.
        name: v.sensitive(v.string().max(MAX_THREAD_OFF_NAME)),
        off: v.boolean(),
        threadId: v.id("threads"),
    })
    .output(v.null())
    .mutation(async ({ args: { kind, name, off, threadId }, ctx: context }) => {
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Servers cannot be turned off for a chat while impersonating");
        }

        const entry = threadOffEntry(kind, name);

        if (entry === null) {
            throw new LunoraError("BAD_REQUEST", "Name the server to turn off");
        }

        const thread = await requireOwnedThreadIgnoringLock(context, threadId, context.user.userId);
        const current = thread.disabledConnectors ?? [];
        const present = current.includes(entry);

        if (present === off) {
            return null;
        }

        if (off && current.length >= MAX_THREAD_OFF_SERVERS) {
            throw new LunoraError("BAD_REQUEST", "This chat already has the most servers turned off", { data: { code: THREAD_OFF_FULL } });
        }

        const next = off ? [...current, entry] : current.filter((existing) => existing !== entry);

        await setThreadOffServers(context.db, thread, next);
        context.log.event("chat.thread_server_off", { count: next.length, kind, off });

        return null;
    });

/**
 * The entries a run in this chat leaves out: the chat's own list and, for a sub-agent child, its lead chat's too (the child's owner
 * can open it and turn a server off there, and what the lead turned off holds for its children). Internal: `chat/lib/run-thread-off.ts`.
 * Throws for a chat it cannot read, which the run answers with no external server, never as "nothing turned off".
 */
export const getRunOffServers = internalQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.string()))
    .query(async ({ args: { threadId }, ctx }) => {
        const lead = await readRunLeadThread(ctx, threadId);
        const ownId = ctx.db.normalizeId("threads", threadId);
        const own = ownId !== null && ownId !== lead._id ? await ctx.db.get("threads", ownId) : null;

        return [...new Set([...(lead.disabledConnectors ?? []), ...(own?.disabledConnectors ?? [])])];
    });

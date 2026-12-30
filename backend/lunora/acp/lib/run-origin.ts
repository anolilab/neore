/** What stands behind a prompt of a run nobody is there for: the round of a task, read from its own rows. */
import type { QueryCtx } from "../../_generated/server";
import type { AgentPlace } from "../../devices/lib/state";
import { cutText } from "../../lib/cut-text";
import type { TaskComputerAgent } from "../../tasks/validators";

/** Of the 200 bytes the computer takes (`ORIGIN_NAME_MAX` in `envelope.rs`), whatever the letters. */
const NAME_CHARS = 64;

/** A name the computer and the chat can show: one line, and short. */
export const runNameOf = (title: string): string => cutText(title.replaceAll(/\p{C}+/gu, " ").trim(), NAME_CHARS) || "Task";

/** Where the round that `runId` names is to run, or null when it is over, was called off, or is not a computer's. */
export const livePlaceOfRun = async (ctx: Pick<QueryCtx, "db">, userId: string, runId: string): Promise<AgentPlace | null> => {
    const id = ctx.db.normalizeId("taskRuns", runId);
    const run = id === null ? null : await ctx.db.get("taskRuns", id);
    const task = run?.status === "running" && run.userId === userId ? await ctx.db.get("tasks", run.taskId) : null;
    const place: TaskComputerAgent | undefined = task?.activeCycle === run?.cycle ? task?.computerAgent : undefined;

    return place ?? null;
};

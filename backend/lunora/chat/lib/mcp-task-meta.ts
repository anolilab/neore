/**
 * Which task of the person's a call to an MCP server comes from: `params._meta["chat.neore/task"]` on every `tools/call` of a task's run,
 * its repair rounds and its sub-agents. Ids only, never the task's title or text. Documented in `docs/mcp.mdx`.
 */
import { taskIdOfChainSource } from "../../sub-agents/logic";

export const MCP_TASK_META_KEY = "chat.neore/task";

export interface McpTaskMeta {
    /** The round of the task (`taskRuns`). Absent for a run that does not know it. */
    runId?: string;
    taskId: string;
}

/** The metadata of a run's chain, or `undefined` when no task started it. */
export const taskMetaOf = (chainSource: string | undefined, runId: string | undefined): McpTaskMeta | undefined => {
    const taskId = taskIdOfChainSource(chainSource);

    return taskId === undefined ? undefined : { ...(runId !== undefined && { runId }), taskId };
};

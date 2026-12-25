/** What an agent step may be set up with. Pure: the editor reads the same lists (`@neore/backend/workflow/agent-step-shape`). */

/**
 * The tools an agent step may be given: ones that only read. Nobody is there to approve a call, and the step may read text a stranger
 * wrote, so a tool that writes, sends or pays is never offered, whatever its permission. The person's own knowledge is only searched
 * when the step names it; their memories and past chats never are.
 */
export const AGENT_STEP_TOOLS = ["webSearch", "retrieve", "academicSearch", "codeSearch", "githubSearch", "knowledgeSearch", "dateTime"] as const;

export type AgentStepTool = (typeof AGENT_STEP_TOOLS)[number];

/** What a step that names no tools gets. */
const DEFAULT_AGENT_STEP_TOOLS: ReadonlyArray<AgentStepTool> = ["webSearch", "retrieve", "dateTime"];

/** The most agent steps in one run. A run has no loops, so this is also the most agent runs it can start. */
export const MAX_AGENT_STEPS = 20;

export interface AgentStepData {
    /** Also offer the connected apps' tools that only read and need no approval. */
    connectors?: boolean;
    label?: string;
    model?: string;
    outputSchema?: unknown;
    /** What the agent is asked to do, with `{{placeholders}}` (`value-schema.ts`). */
    prompt?: string;
    /** Absent: {@link DEFAULT_AGENT_STEP_TOOLS}. Empty: none. */
    tools?: string[];
}

/** The tools of a step: what it names, never more than {@link AGENT_STEP_TOOLS}. */
export const toolsOfStep = (tools: ReadonlyArray<string> | undefined): AgentStepTool[] =>
    tools === undefined ? [...DEFAULT_AGENT_STEP_TOOLS] : AGENT_STEP_TOOLS.filter((tool) => tools.includes(tool));

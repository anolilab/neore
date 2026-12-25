/**
 * The latch of a reply that holds a teammate's text (`chat/teammate-steering.ts`): from the step that takes it, the
 * reply is not the owner's alone, and nothing in it acts with the owner's standing without the owner saying so.
 *
 * One object per run, shared by the take (`createRunSteering`) and the run's tools, so a delivery between two steps
 * applies to every call after it. It only ever closes: not by a later veto, a revoked grant or a deleted row.
 */
import type { ToolSet } from "ai";

import { TEAMMATE_STEERING } from "../../env";
import { MESSAGE_WORKER_TOOL_NAME, SUB_AGENT_TOOL_NAME } from "../../sub-agents/logic";
import { REQUEST_SECRET_TOOL_NAME, SAVE_SECRET_AS_PROVIDER_KEY_TOOL_NAME, SET_MCP_SERVER_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import { SEND_SECRET_TOOL_NAME } from "../tools/send-secret-constants";
import { BUILTIN_TOOLS_PRIVATE_CHAT_ONLY } from "./person-tools";
import { PULL_REQUEST_TOOLS } from "./tool-builder";

export interface RunLatch {
    teammate: boolean;
}

/**
 * Refused outright in a latched reply: what starts another run, whose own tools would ask nobody; what reads or changes
 * what is the owner's alone; and what spends the owner's secrets, saved logins or repository access.
 */
export const isRefusedWhenLatched = (name: string): boolean =>
    [
        "delegateToCodingAgent",
        "keepChatAfterMerge",
        "linkIssue",
        MESSAGE_WORKER_TOOL_NAME,
        REQUEST_SECRET_TOOL_NAME,
        SAVE_SECRET_AS_PROVIDER_KEY_TOOL_NAME,
        SEND_SECRET_TOOL_NAME,
        SET_MCP_SERVER_SECRET_TOOL_NAME,
        "signInWithSavedLogin",
        SUB_AGENT_TOOL_NAME,
        "waitForPerson",
    ].includes(name) ||
    (BUILTIN_TOOLS_PRIVATE_CHAT_ONLY as ReadonlyArray<string>).includes(name) ||
    // Read at the call, not at load: the registry imports the tools, which import the run code that imports this.
    PULL_REQUEST_TOOLS.includes(name);

export const LATCHED_REFUSAL = "Not run: this reply holds a message from another person, so this tool is not available in it.";

type Callable = (this: unknown, ...args: unknown[]) => unknown;

/** A run's tools: held to `latch` wherever it may close, which is a latched run or one a teammate may reach. Else as built. */
export const toolsUnderLatch = <Tools extends ToolSet>(tools: Tools, latch: RunLatch): Tools =>
    latch.teammate || TEAMMATE_STEERING ? latchTools(tools, latch) : tools;

/**
 * `tools` held to `latch`, read at every call. Latched, each call asks the owner, whatever its permission, a timed
 * allow, a `full` mode or the quick check would have said; the refused ones ask nothing and fail when run. A tool that
 * reads its target before it asks (`looksBeforeAsk`) still does, so the approved call has its record.
 */
export const latchTools = <Tools extends ToolSet>(tools: Tools, latch: RunLatch): Tools =>
    Object.fromEntries(
        Object.entries(tools).map(([name, tool]) => {
            const { execute, needsApproval } = tool as { execute?: Callable; needsApproval?: boolean | Callable };

            async function asked(this: unknown, input: unknown, options: object): Promise<boolean> {
                if (!latch.teammate) {
                    return typeof needsApproval === "function" ? Boolean(await needsApproval.call(this, input, options)) : needsApproval === true;
                }

                if (isRefusedWhenLatched(name)) {
                    return false;
                }

                if ((tool as { looksBeforeAsk?: boolean }).looksBeforeAsk === true && typeof needsApproval === "function") {
                    // The read may fail: the call still asks, and its empty record refuses the approved one.
                    await Promise.resolve(needsApproval.call(this, input, { ...options, asking: true })).catch(() => undefined);
                }

                return true;
            }

            function run(this: unknown, ...args: unknown[]): unknown {
                if (latch.teammate && isRefusedWhenLatched(name)) {
                    throw new Error(LATCHED_REFUSAL);
                }

                return execute!.apply(this, args);
            }

            return [name, { ...tool, needsApproval: asked, ...(execute && { execute: run }) }];
        }),
    ) as unknown as Tools;

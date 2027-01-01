/**
 * What a running host turn is doing, read off its chunks for the live view: the agent's latest plan and its tool calls,
 * each tool at its latest report. Live only: the saved reply keeps none of it but, for its owner, whether a check ran
 * after the last file change (`reply-check.ts`) and how many calls of each kind there were (`reply-steps.ts`), and a
 * public viewer never gets it (`chat/streaming/index.ts#getStreamBody`). Pure, so the shape is pinned without a database.
 */
import type { Doc } from "../../_generated/dataModel";

type ChunkEvent = NonNullable<Doc<"persistentChunks">["event"]>;
type PlanEvent = Extract<ChunkEvent, { kind: "plan" }>;
type ToolEvent = Extract<ChunkEvent, { kind: "tool" }>;
type OutputEvent = Extract<ChunkEvent, { kind: "tool_output" }>;

export interface HostActivityTool {
    exit?: OutputEvent["exit"];
    id: string;
    /** The tail of what the call printed, masked on the desktop. */
    output?: string;
    status: ToolEvent["status"];
    title: string;
    toolKind: string;
}

export interface HostActivity {
    /** The latest plan the turn received, whole; absent when the agent sent none. */
    plan?: PlanEvent["entries"];
    /** For how many minutes the agent has shown no sign of life (`silence.ts`); absent while it is not silent. */
    silentMinutes?: number;
    /** The turn's own tool calls in the order they started, the most recent {@link MAX_ACTIVITY_TOOLS}. */
    tools: HostActivityTool[];
    /** The turn waits for the person's own model server, which is busy or down. */
    waitsForServer?: true;
}

/** The tool rows a live view gets: a long turn shows its latest calls, not every one it made. */
export const MAX_ACTIVITY_TOOLS = 50;

/** The activity in a turn's chunks, or undefined when it has no plan and no tool call and waits for no server. */
export const hostActivityOf = (chunks: ReadonlyArray<Pick<Doc<"persistentChunks">, "event">>): HostActivity | undefined => {
    let plan: PlanEvent["entries"] | undefined;
    let waitsForServer = false;
    const tools = new Map<string, HostActivityTool>();

    for (const { event } of chunks) {
        switch (event?.kind) {
            case "linked_server": {
                waitsForServer = event.waiting;
                break;
            }
            case "plan": {
                plan = event.entries;
                break;
            }
            case "tool": {
                // A later report of a call replaces the earlier one in place, so a row keeps its position and what it printed.
                const { exit, output } = tools.get(event.id) ?? {};

                tools.set(event.id, {
                    id: event.id,
                    status: event.status,
                    title: event.title,
                    toolKind: event.toolKind,
                    ...(output !== undefined && { output }),
                    ...(exit !== undefined && { exit }),
                });
                break;
            }
            case "tool_output": {
                const tool = tools.get(event.id);

                // Output is posted after its call's first report; one for a call never reported has no row to go on.
                if (tool !== undefined) {
                    // The exit is the terminal's own: a later output of another command in the same call has none yet, so the old one goes.
                    const next = { ...tool, output: event.output };

                    delete next.exit;

                    if (event.exit !== undefined) {
                        next.exit = event.exit;
                    }

                    tools.set(event.id, next);
                }

                break;
            }
            default: {
                break;
            }
        }
    }

    if (plan === undefined && tools.size === 0 && !waitsForServer) {
        return undefined;
    }

    return { ...(plan !== undefined && { plan }), tools: [...tools.values()].slice(-MAX_ACTIVITY_TOOLS), ...(waitsForServer && { waitsForServer: true }) };
};

/**
 * What a running host turn is doing, read off its chunks for the live view: the agent's latest plan and its tool calls,
 * each tool at its latest report. Live only: the saved reply keeps none of it but, for its owner, whether a check ran
 * after the last file change (`reply-check.ts`), how many calls of each kind there were (`reply-steps.ts`) and how
 * the agent's own helpers came out (`reply-helpers.ts`), and a public viewer never gets it
 * (`chat/streaming/index.ts#getStreamBody`). Pure, so the shape is pinned without a database.
 */
import type { Doc } from "../../_generated/dataModel";
import { type HelperTally, helperResultOf, MAX_COUNTED_HELPERS, noteHelper } from "./reply-helpers";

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

/** One of the agent's own helpers while its turn runs. */
export interface HostActivityHelper {
    /** How long it ran, once it ended and where the computer timed it. */
    durationMs?: number;
    id: string;
    /** Absent where it is not known: one left running in the background, whose end is never told. */
    status?: "done" | "failed" | "running" | "stopped";
    /** The title of the call that started it, masked on the desktop as every call's is; absent where that call was not reported. */
    title?: string;
}

export interface HostActivity {
    /**
     * The agent's own helpers: how many run (zero also where one's state is not known), how many there are, and the first {@link MAX_ACTIVITY_HELPERS}
     * with the running ones first. All zero: there are more than are counted, and nothing is said of them.
     */
    helpers?: { rows: HostActivityHelper[]; running: number; total: number };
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

/** The helper rows a live view gets: the rest are counted. */
export const MAX_ACTIVITY_HELPERS = 20;

const helpersOf = (tally: HelperTally, tools: ReadonlyMap<string, HostActivityTool>): NonNullable<HostActivity["helpers"]> => {
    const rows = [...tally].map(([id, helper]): HostActivityHelper => {
        const { durationMs } = helper;
        const call = tools.get(id);
        // The rule of the saved counts; what they call not finished is, while the turn runs, still running.
        const result = helperResultOf(call?.status, helper);

        return {
            id,
            ...(result !== "unknown" && { status: result === "unfinished" ? "running" : result }),
            ...(call !== undefined && { title: call.title }),
            ...((result === "done" || result === "failed") && durationMs !== undefined && { durationMs }),
        };
    });
    const running = rows.filter((row) => row.status === "running");

    return {
        rows: [...running, ...rows.filter((row) => row.status !== "running")].slice(0, MAX_ACTIVITY_HELPERS),
        running: rows.some((row) => row.status === undefined) ? 0 : running.length,
        total: rows.length,
    };
};

/** The activity in a turn's chunks, or undefined when it has no plan, no tool call and no helper, and waits for no server. */
export const hostActivityOf = (chunks: ReadonlyArray<Pick<Doc<"persistentChunks">, "event">>): HostActivity | undefined => {
    let plan: PlanEvent["entries"] | undefined;
    let waitsForServer = false;
    const tools = new Map<string, HostActivityTool>();
    const helpers: HelperTally = new Map();

    for (const { event } of chunks) {
        noteHelper(helpers, event);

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

    if (plan === undefined && tools.size === 0 && helpers.size === 0 && !waitsForServer) {
        return undefined;
    }

    return {
        // Past the counted bound the tally stops, and a total cut short would be a wrong one.
        ...(helpers.size > 0 && { helpers: helpers.size > MAX_COUNTED_HELPERS ? { rows: [], running: 0, total: 0 } : helpersOf(helpers, tools) }),
        ...(plan !== undefined && { plan }),
        tools: [...tools.values()].slice(-MAX_ACTIVITY_TOOLS),
        ...(waitsForServer && { waitsForServer: true }),
    };
};

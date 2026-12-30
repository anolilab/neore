/**
 * Who works a task: the chat agent, a coding agent in the cloud, or one on the person's own computer. One decision ({@link workerOf}), and one table of what differs
 * ({@link WORKERS}): what can be set beside each, and who may start it. A new worker does not compile until it is in there.
 */
import { LunoraError } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { StandingCtx } from "../auth/lib/caller-session";
import { callerSignInStanding } from "../auth/lib/caller-session";
import { requireOwnSignIn } from "../auth/lib/own-sign-in";
import { isValidBranchName, parseRepoUrl } from "../coding-agents/commands";
import type { PrecheckConfig } from "../triggers/validators";
import { refuseUnsendable, resolveComputerAgent } from "./computer-agent";
import type { TaskRunDestination } from "./logic";
import type { TaskScope } from "./scope";
import type { TaskBegunBy, TaskComputerAgent } from "./validators";

type WorkerKind = "chat" | "cloud" | "computer";

type Assignment = Pick<Doc<"tasks">, "codingAgent" | "computerAgent">;

/** A task, or what a request says of one: `null` and absent name no worker. */
interface Worked {
    codingAgent?: unknown;
    computerAgent?: unknown;
}

/** What only our own runs know, and a worker of another kind can do nothing with. */
type WorkerField = "check" | "effort" | "limits" | "model" | "project" | "runDestination" | "skill";

interface Worker {
    /** An organization has to allow agents that approve their own tools (`auth/lib/permission-cap-read.ts`). */
    isUnattended: boolean;
    /** It starts a program on the person's computer: nobody else sets one up, changes one or starts one, whatever else their sign-in may do. */
    needsOwnSignIn: boolean;
    /** Refusing the combination beats silently ignoring half of it. */
    refuses: Readonly<Partial<Record<WorkerField, string>>>;
}

const onComputer = (what: string): string => `A task for an agent on your computer cannot also have ${what}`;

export const WORKERS: Readonly<Record<WorkerKind, Worker>> = {
    chat: { isUnattended: false, needsOwnSignIn: false, refuses: {} },
    cloud: {
        isUnattended: true,
        needsOwnSignIn: false,
        refuses: {
            check: "A task assigned to a coding agent cannot check first: text from a page or a chat must never drive a shell. Remove the check, or let the chat agent work it.",
            effort: "A task assigned to a coding agent cannot have a reasoning effort",
            limits: "A task assigned to a coding agent cannot be limited to tools, files or skills. Remove the limits, or let the chat agent work it.",
            model: "A task assigned to a coding agent cannot also have a skill or a model",
            project: "A task assigned to a coding agent cannot have a project or a run destination",
            runDestination: "A task assigned to a coding agent cannot have a project or a run destination",
            skill: "A task assigned to a coding agent cannot also have a skill or a model",
        },
    },
    computer: {
        isUnattended: true,
        needsOwnSignIn: true,
        refuses: {
            check: onComputer("a check first"),
            effort: onComputer("a reasoning effort"),
            limits: onComputer("limits"),
            model: onComputer("a model"),
            project: onComputer("a project"),
            runDestination: onComputer("a run destination"),
            skill: onComputer("a skill"),
        },
    },
};

export const workerOf = ({ codingAgent, computerAgent }: Worked): WorkerKind => {
    if (computerAgent) {
        return "computer";
    }

    return codingAgent ? "cloud" : "chat";
};

export const OWN_SIGN_IN_ONLY =
    "A task for an agent on your computer can only be created, changed or started by you yourself, signed in to the Neore app. An API key, an agent or an admin acting as you cannot.";

/** The one gate before a task is set up, changed or started by a request. */
export const requireMayStart = async (ctx: StandingCtx, ...tasks: ReadonlyArray<Worked>): Promise<void> => {
    if (tasks.some((task) => WORKERS[workerOf(task)].needsOwnSignIn)) {
        await requireOwnSignIn(ctx, { other: OWN_SIGN_IN_ONLY });
    }
};

/** Whose doing a request is, for the tasks that start because of it ({@link startsBehind}). */
export const callerBegins = async (ctx: StandingCtx): Promise<TaskBegunBy> => ((await callerSignInStanding(ctx)) === "own" ? "owner" : "other");

/** Whether a task that waited may start by itself behind what `begunBy` set off. */
export const startsBehind = (begunBy: TaskBegunBy, task: Worked): boolean => begunBy === "owner" || !WORKERS[workerOf(task)].needsOwnSignIn;

/** What a save says of the worker and of what stands beside it. */
export interface WorkerInput {
    codingAgent?: { agent: "claude_code" | "codex"; branch?: string; openPr?: boolean; repoUrl: string };
    /** An agent on one of the person's own computers. `null` removes it; absent keeps the task's own. Only ever passed for the person's own sign-in. */
    computerAgent?: { agentKey: string; deviceId: string; folderId: string } | null;
    instructions: string;
    model?: string;
    /** `null` removes the check; absent keeps the one the task has, while it repeats. */
    precheck?: PrecheckConfig | null;
    projectId?: Doc<"tasks">["projectId"];
    reasoningEffort?: number;
    runDestination?: TaskRunDestination;
    /** `null` removes the limits; absent keeps the ones the task has. */
    scope?: TaskScope | null;
    skillId?: Doc<"tasks">["skillId"];
    successCriteria?: string;
    title: string;
}

/** A coding agent in the cloud, validated and with its repository normalised. */
const resolveCodingAgent = (codingAgent: NonNullable<WorkerInput["codingAgent"]>): NonNullable<WorkerInput["codingAgent"]> => {
    let repoUrl: string;

    try {
        repoUrl = parseRepoUrl(codingAgent.repoUrl).cloneUrl;
    } catch (error) {
        throw new LunoraError("BAD_REQUEST", error instanceof Error ? error.message : "Invalid repository");
    }

    const branch = codingAgent.branch?.trim() || undefined;

    if (branch !== undefined && !isValidBranchName(branch)) {
        throw new LunoraError("BAD_REQUEST", "Invalid branch name");
    }

    return { agent: codingAgent.agent, ...(branch && { branch }), openPr: codingAgent.openPr === true, repoUrl };
};

const holdsLimits = (scope: TaskScope | null | undefined): boolean => Object.values(scope ?? {}).some((list) => list !== undefined);

/**
 * The worker of the task after this save, or a refusal. `kept`: the check and the limits the task has already, where the save leaves them out. A task that goes to a computer
 * leaves them behind; one that goes to a cloud agent has to be freed of them first, as it always had.
 */
export const resolveWorker = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    input: WorkerInput,
    { computerAgent: kept, precheck, scope }: Partial<Pick<Doc<"tasks">, "computerAgent" | "precheck" | "scope">>,
): Promise<Assignment> => {
    // Absent keeps it: a client that does not know the field must not take the task from the computer, nor hand it to the chat agent.
    const chosen = input.computerAgent === undefined && !input.codingAgent ? kept : (input.computerAgent ?? undefined);

    if (chosen && input.codingAgent) {
        throw new LunoraError("BAD_REQUEST", onComputer("a coding agent in the cloud"));
    }

    const codingAgent = input.codingAgent && resolveCodingAgent(input.codingAgent);
    // The same pair is kept as it is: an edit of the words must not fail because the computer's switch is off today. Each run judges that again.
    const isSame = kept?.agentKey === chosen?.agentKey && kept?.deviceId === chosen?.deviceId && kept?.folderId === chosen?.folderId;
    const computerAgent: TaskComputerAgent | undefined = chosen && (isSame ? kept : await resolveComputerAgent(ctx, userId, chosen));
    const worker = WORKERS[workerOf({ codingAgent, computerAgent })];
    const isLeftOut = codingAgent !== undefined;
    const given: Readonly<Record<WorkerField, boolean>> = {
        check: Boolean(input.precheck === undefined && isLeftOut ? precheck : input.precheck),
        effort: input.reasoningEffort !== undefined,
        limits: holdsLimits(input.scope === undefined && isLeftOut ? scope : input.scope),
        model: Boolean(input.model),
        project: input.projectId !== undefined,
        runDestination: input.runDestination !== undefined && input.runDestination !== "new_thread",
        skill: input.skillId !== undefined,
    };
    const [refusal] = (Object.keys(given) as WorkerField[]).flatMap((field) => (given[field] ? (worker.refuses[field] ?? []) : []));

    if (refusal !== undefined) {
        throw new LunoraError("BAD_REQUEST", refusal);
    }

    if (computerAgent !== undefined) {
        refuseUnsendable(computerAgent.agentKey, input);
    }

    return { codingAgent, computerAgent };
};

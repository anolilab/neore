/**
 * The model a chat on a computer is started for (`acpSessions.model`), when the person chose one before the agent ran.
 *
 * Neore holds no list of a coding agent's models: what can be chosen is what that agent itself reported on that computer, read back from its newest session there,
 * and the call to the computer carries only ids from it. The computer asks the agent again: its session opens on the model or not at all.
 */
import { cutText } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { START_MODEL_NAME_MAX, type vStartModel } from "../validators";

export type StartModel = Infer<typeof vStartModel>;

type Session = Doc<"acpSessions">;

/** The newest sessions of an agent that are read for its list: the ones before a report are starts that failed. */
const SESSIONS_READ = 10;

interface ReportedModels {
    /** Empty for an agent that reported its options and none that sets its model. */
    models: { name: string; value: string }[];
    optionId?: string;
    /** When the session that reported them began: a list is as old as that, whatever else the agent reported since. */
    reportedAt: number;
}

/** The option that sets the model. Never one that can be a permission mode, by the rule a change of an open session follows (`remote.ts#setHostOption`). */
const modelOptionOf = (state: Session["agentState"]) =>
    state?.configOptions?.find((option) => option.category?.toLowerCase() === "model" && state.modes?.available.some((mode) => mode.id === option.id) !== true);

/** The models of an option, by names that tell them apart: two the agent calls the same carry their id too. */
const modelsOf = (option: NonNullable<ReturnType<typeof modelOptionOf>>): { name: string; value: string }[] =>
    option.choices
        .filter(({ value }) => value !== "")
        .map(({ name, value }, _index, all) => {
            const isShared = all.filter((other) => other.name === name).length > 1;

            // The name gives way, never the id: it is what tells the two apart.
            return { name: isShared ? `${cutText(name, START_MODEL_NAME_MAX - value.length - 2)}, ${value}` : name, value };
        });

/** The models `agentKey` last reported on this computer, or null when none of its newest sessions there reported anything. */
export const reportedModels = async (
    ctx: Pick<QueryCtx, "db">,
    { agentKey, deviceId, userId }: { agentKey: string; deviceId: Id<"devices">; userId: string },
): Promise<ReportedModels | null> => {
    const { page } = await ctx.db.acpSessions.findMany({
        limit: SESSIONS_READ,
        orderBy: [{ _creationTime: "desc" }],
        where: { agentKey, deviceId, userId },
    });
    const at = page.findIndex(({ agentState }) => agentState?.configOptions !== undefined || agentState?.models !== undefined);
    const session = page[at];

    if (session === undefined) {
        return null;
    }

    const option = modelOptionOf(session.agentState);
    // The agent said so at a start after that report.
    const gone = new Set(
        page
            .slice(0, at)
            .filter(({ model, startFailure }) => startFailure === "model_gone" && model?.optionId === option?.id)
            .map(({ model }) => model?.valueId),
    );

    return {
        models: option === undefined ? [] : modelsOf(option).filter(({ value }) => !gone.has(value)),
        ...(option !== undefined && { optionId: option.id }),
        reportedAt: session.createdAt,
    };
};

/** The model a session is on, for one that was started for a model: as its agent last reported it, since it can be changed in the chat, else the one chosen. */
export const currentModelOf = ({ agentState, model }: Pick<Session, "agentState" | "model">): StartModel | undefined => {
    if (model === undefined) {
        return undefined;
    }

    const option = modelOptionOf(agentState);
    const choice = option === undefined ? undefined : modelsOf(option).find(({ value }) => value === option.currentValue);

    return option === undefined || choice === undefined ? model : { name: choice.name, optionId: option.id, valueId: choice.value };
};

/** Every reason a session never opened, and what it says of the model the chat was started for. */
const MODEL_PROBLEMS = {
    agent_signed_out: undefined,
    model_gone: "gone",
    model_refused: "refused",
    model_unanswered: "unanswered",
    model_unconfirmed: "unconfirmed",
    model_unlisted: "unlisted",
    project_untrusted: undefined,
} as const satisfies Record<NonNullable<Session["startFailure"]>, string | undefined>;

/** Why a session never opened, when it was over its model. */
export const modelProblemOf = ({ startFailure }: Pick<Session, "startFailure">) => (startFailure === undefined ? undefined : MODEL_PROBLEMS[startFailure]);

/**
 * Whether a session that never opened leaves open what became of the saved session it was to load: it ended over the chat's model or a project nobody trusts there, or
 * its start was made for something nobody typed, which can be refused or called off at any point. The next start asks for the saved session again.
 */
export const leavesSavedSession = (session: Pick<Session, "startedForOrigin" | "startFailure">): boolean =>
    session.startedForOrigin === true || session.startFailure === "project_untrusted" || modelProblemOf(session) !== undefined;

/** The model the next session of an agent in a chat starts on: the one its last session there was on. None for a chat started without one. */
export const carriedModel = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, agentKey: string): Promise<StartModel | undefined> => {
    const last = await ctx.db.acpSessions.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { agentKey, threadId } });

    return last ? currentModelOf(last) : undefined;
};

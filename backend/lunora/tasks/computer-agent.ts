/** The agent on the person's computer that a task names: how it is chosen, what it is told, and what the person is told of its work. Rules: `docs/agents/unattended-runs.md`. */
import { LunoraError } from "lunorash/server";

import type { QueryCtx } from "../_generated/server";
import { ANSWER_MINUTES } from "../acp/lib/constants";
import { namesCommand } from "../acp/lib/origin";
import { FEW_PLACES } from "../acp/lib/run-facts";
import { CLEAN_UP, fitsRunCall, placeRefusal, RUN_REFUSALS } from "../acp/lib/run-place";
import { offerOf } from "../acp/lib/start";
import type { RunCounts } from "../acp/validators";
import type { TaskComputerAgent } from "./validators";

/** The person's choice with what the computer calls it, or a refusal in words. A computer that is off can be chosen; one that could not take a run at all cannot. */
export const resolveComputerAgent = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    { agentKey, deviceId, folderId }: { agentKey: string; deviceId: string; folderId: string },
): Promise<TaskComputerAgent> => {
    const id = ctx.db.normalizeId("devices", deviceId);
    const device = id === null ? null : await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: id, userId } });
    const refused = placeRefusal(device, { agentKey, folderId });
    const offer = offerOf(device, agentKey, folderId);

    if (device === null || offer === undefined || refused !== undefined) {
        throw new LunoraError("BAD_REQUEST", RUN_REFUSALS[refused ?? "removed"].text);
    }

    return { agentKey, agentLabel: offer.agentLabel, deviceId: device._id, deviceName: device.name, folderId, folderLabel: offer.folderLabel };
};

interface TaskWords {
    instructions: string;
    successCriteria?: string;
    title: string;
}

/**
 * What the agent gets. The chat goes without the project's own settings, so the files of instructions are not loaded and it is told to read them. The words of the
 * task stand in the JSON, so none of them is at the start of a line the agent could take for a command of its own.
 */
export const buildComputerPrompt = ({ instructions, successCriteria, title }: TaskWords): string =>
    [
        "You are working on a task that was started while the person is away. You work in a worktree of your own, in a new chat that knows nothing of earlier runs.",
        `Whatever you have to ask permission for waits for the person, and the run is stopped when nobody answers within ${String(ANSWER_MINUTES)} minutes. So do as much as you can without it, and leave out what is not needed.`,
        "If the folder has a CLAUDE.md or an AGENTS.md, read it first: it was not loaded for you.",
        `TASK:\n${JSON.stringify({ instructions, successCriteria: successCriteria ?? null, title }, null, 2)}`,
        "End with a short summary: what you changed, what you checked and how, and what is left for the person to do.",
    ].join("\n\n");

/** Refuses words that the computer would refuse at every run: ones that name a command or a skill of the agent, which can allow tools in advance, and more than a call takes. */
export const refuseUnsendable = (agentKey: string, words: TaskWords): void => {
    const prompt = buildComputerPrompt(words);

    if ([words.title, words.instructions, words.successCriteria ?? "", prompt].some((text) => namesCommand(text, agentKey))) {
        throw new LunoraError(
            "BAD_REQUEST",
            "The instructions name a slash command or a skill. Those can allow tools in advance, so a run that nobody is there for must not use one. Say in words what the agent should do.",
        );
    }

    if (!fitsRunCall(prompt)) {
        throw new LunoraError(
            "BAD_REQUEST",
            "The instructions are too long to be sent to a computer. Shorten them, or put the details in a file of the folder and tell the agent to read it.",
        );
    }
};

const roomText = (placesLeft: number): string => {
    if (placesLeft === 0) {
        return "no room for another run";
    }

    return placesLeft === 1 ? "room for 1 more run" : `room for ${String(placesLeft)} more runs`;
};

/** Says that the folder is almost out of places for worktrees, before a run is skipped for it. */
const placesText = ({ placesLeft }: RunCounts): string | undefined =>
    placesLeft === undefined || placesLeft > FEW_PLACES ? undefined : `The folder has ${roomText(placesLeft)}. ${CLEAN_UP}`;

/** The files the rules let a run change, however it ended, and what to do before anything there is used. Nothing when there were none. Never a name of a file: those stay there. */
export const changesText = (counts: RunCounts | undefined): string | undefined => {
    if (counts === undefined || counts.changed === 0) {
        return undefined;
    }

    const { changed, runLater } = counts;
    const files = changed === 1 ? "1 file" : `${String(changed)} files`;
    const themselves = runLater === 1 ? "itself" : "themselves";
    const later = runLater > 0 ? ` ${String(runLater)} of them can run by ${themselves} later, for example a script or a setting.` : "";

    return `Changed ${files} by your rule.${later} Look at the changes in the chat before you build or run anything there. You can commit them or open a pull request there too.`;
};

/** What the notice of a finished run says, from the computer's own count. `unchanged`: where the rules let it change nothing. */
export const finishedText = (counts: RunCounts | undefined, unchanged = "Nothing was changed by your rules."): string =>
    ["Finished.", changesText(counts) ?? unchanged, counts && placesText(counts)].filter(Boolean).join(" ");

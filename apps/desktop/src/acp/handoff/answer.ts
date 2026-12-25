import type { MoveAnswer } from "../move/answer";
import { MoveRefused } from "../move/types";
import { captureHandoff, planHandoff } from "./capture";
import type { HandoffEnvironment } from "./environment";
import { deleteHandoff } from "./remove";
import type { HandoffRequest } from "./types";
import { HandoffRefused, handoffWord } from "./types";

const answerOf = async (request: HandoffRequest, env: HandoffEnvironment, expiresAt: number): Promise<MoveAnswer> => {
    switch (request.mode) {
        case "capture": {
            return { keep: true, list: JSON.stringify(await captureHandoff(request, env, expiresAt)) };
        }
        case "delete": {
            return { keep: true, list: JSON.stringify(await deleteHandoff(request, env, expiresAt)) };
        }
        default: {
            return { list: JSON.stringify(await planHandoff(request, env, expiresAt)) };
        }
    }
};

/**
 * Carries out one handoff call and answers its closed document, or throws one fixed word (`HandoffRefused`). Whatever goes wrong inside is that word, never
 * the error's own text: a git line or a file error carries paths and addresses, and none of it is signed, stored in a receipt, logged or sent.
 */
export const runHandoff = async (request: HandoffRequest, env: HandoffEnvironment, expiresAt: number): Promise<MoveAnswer> => {
    try {
        return await answerOf(request, env, expiresAt);
    } catch (error) {
        if (error instanceof HandoffRefused) {
            throw error;
        }

        if (error instanceof MoveRefused) {
            throw new HandoffRefused(handoffWord(error.phrase));
        }

        env.log?.(`acp_handoff ${request.mode}: ${error instanceof Error ? error.constructor.name : typeof error}`);

        throw new HandoffRefused("failed");
    }
};

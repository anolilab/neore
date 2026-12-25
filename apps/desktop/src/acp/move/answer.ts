import { applyMove } from "./apply";
import type { MoveEnvironment } from "./environment";
import { MOVE_LIST_MAX_BYTES, planMove } from "./plan";
import type { MoveRequest } from "./types";
import { MoveRefused } from "./types";

/** What a signed `acp_move` answers: the closed document the core signs, and whether a redelivery must sign it again (an apply's `ready`; a plan's list holds paths and is never kept). */
export interface MoveAnswer {
    keep?: true;
    list: string;
}

/**
 * Carries out one move call. A plan answers its document; an apply answers `ready` or throws one fixed word (`MoveRefused`). Whatever goes wrong
 * inside is that word, never the error's own text: a git line or a file error carries paths, and neither is signed, stored in a receipt or sent.
 */
export const runMove = async (request: MoveRequest, env: MoveEnvironment, expiresAt: number): Promise<MoveAnswer> => {
    try {
        if (request.mode === "plan") {
            const document = JSON.stringify(await planMove(request, env, expiresAt));

            if (Buffer.byteLength(document) > MOVE_LIST_MAX_BYTES) {
                throw new MoveRefused("failed");
            }

            return { list: document };
        }

        return { keep: true, list: JSON.stringify(await applyMove(request, env, expiresAt)) };
    } catch (error) {
        if (error instanceof MoveRefused) {
            throw error;
        }

        // The class and the step, nothing of the error's text: it may carry a path or a line of git's.
        env.log?.(`acp_move ${request.mode}: ${error instanceof Error ? error.constructor.name : typeof error}`);

        throw new MoveRefused("failed");
    }
};

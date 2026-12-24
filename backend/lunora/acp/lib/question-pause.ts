import { QUESTION_REQUEST_ID_MAX } from "./question-limits";

/**
 * A form question waits in the same list as a permission request (`persistentStreams.hostPendingPermissions`: what the turn waits on the
 * person for), so the reaper, a worker run and the turn's end treat both alike. The two have separate id spaces on the computer, so a
 * question's entry carries a prefix: a permission's answer never closes a question and the other way round. The entry also carries the
 * slot (`seq`) of the request's chunk, so the live read fetches just those chunks by index and costs nothing while no question waits.
 */
const QUESTION_PAUSE_PREFIX = "question:";

/** The longest entry: the prefix, a slot of up to 10 digits, a colon and the request id. */
export const QUESTION_PAUSE_ID_MAX = QUESTION_PAUSE_PREFIX.length + 10 + 1 + QUESTION_REQUEST_ID_MAX;

const ENTRY = /^question:(\d{1,10}):([\s\S]+)$/u;

/** The entry a question's request has in the pause list, `seq` being the chunk that carries the request. */
export const questionPauseId = (seq: number, requestId: string): string => `${QUESTION_PAUSE_PREFIX}${String(seq)}:${requestId}`;

/** Whether a pause list entry is a question's, whatever its shape. */
export const isQuestionPauseId = (pauseId: string): boolean => pauseId.startsWith(QUESTION_PAUSE_PREFIX);

/** Marks a permission whose own id would read as one of the two prefixes. The id comes with the computer's post and is not trusted to be free of them. */
const PERMISSION_ESCAPE = "permission:";

/** The entry a permission request has in the pause list: its id as posted, escaped only where it could be mistaken for another entry. */
export const permissionPauseId = (requestId: string): string =>
    requestId.startsWith(QUESTION_PAUSE_PREFIX) || requestId.startsWith(PERMISSION_ESCAPE) ? `${PERMISSION_ESCAPE}${requestId}` : requestId;

/** The slot and request id of a question's entry, or undefined for an entry of any other shape. */
export const parseQuestionPause = (pauseId: string): { requestId: string; seq: number } | undefined => {
    const match = ENTRY.exec(pauseId);

    return match ? { requestId: match[2] ?? "", seq: Number(match[1]) } : undefined;
};

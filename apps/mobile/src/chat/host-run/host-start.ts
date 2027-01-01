/** A message to a coding agent on a paired computer (`POST /hosts/send`), answered in the shape of a cloud start so one send path serves both. */
import type { DraftFrom } from "@neore/backend/not-typed-text";
import type { HostSendError } from "@neore/client-runtime";
import { MAX_HOST_PROMPT_CHARS, postHostMessage } from "@neore/client-runtime";

import type { StartedChat } from "../chat-api";
import { ChatError } from "../chat-api";
import type { HostRunText } from "./text";

/** The codes a refused chat has on the cloud path, so the screen clears a locked or missing chat whichever way it was sent to. */
const THREAD_CODES: Partial<Record<HostSendError, string>> = { locked: "thread_locked", not_found: "thread_not_found" };

/**
 * Posts one try. The `clientMessageId` is the request id: every retry of a send finds the first try, never a second turn. A refusal is a
 * `ChatError` in the person's words; an answer that never came is one that is not a refusal, so the send is tried again under its id.
 * There is no reply stream to follow (`streaming: false`): the turn is shown from the chat's live stream (`HostTurnView`), the same whoever sent it.
 */
export const startHostTurn = async ({
    clientMessageId,
    draftFrom,
    jwt,
    prompt,
    text,
    threadId,
    typed,
    ...options
}: {
    backendUrl: string;
    clientMessageId: string;
    draftFrom?: DraftFrom;
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    jwt: string;
    prompt: string;
    text: HostRunText;
    threadId: string;
    /** The person typed all of the prompt in the message box. */
    typed: boolean;
}): Promise<StartedChat> => {
    if (prompt.length > MAX_HOST_PROMPT_CHARS) {
        throw new ChatError(text.too_large, { code: "too_large", isRefusal: true });
    }

    // Continue's words are the app's and name nothing, also when they are sent again after a failure. Said as the person's: for a prompt nobody vouches for, Claude Code is
    // started again to take it as written, and what it left running in the background ends with that.
    const isContinue = prompt === text.continuePrompt;
    const result = await postHostMessage(
        { draftFrom, requestId: clientMessageId, text: prompt, threadId, ...typed && { typed }, ...isContinue && { own: true } },
        { ...options, token: async () => jwt },
    );

    if (!result.ok) {
        throw new ChatError(text[result.error], { code: THREAD_CODES[result.error] ?? result.error, isRefusal: result.error !== "unreachable" });
    }

    return {
        contentType: "text",
        ...result.duplicate === true && { duplicate: true },
        messageId: result.messageId ?? "",
        // eslint-disable-next-line unicorn/no-null -- a start with no reply stream says so with null (`StartedChat`)
        streamId: null,
        streaming: false,
        threadId,
    };
};

import type { SavedHostSteer } from "@neore/backend/acp/host-steers";
import type { HostStop } from "@neore/backend/acp/host-stop";
import type { SavedHostQuestion } from "@neore/backend/agent/ui-messages";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { DELETED_USER_MARKER } from "@neore/backend/gdpr/constants";
import { promptOriginOf } from "@neore/chat-ui/utils/prompt-origin";
import { hasClearDivider } from "@neore/client-runtime";

import type { AgentChanges } from "@/chat/agent-changes/agent-patches";
import { filesOf, isFilePart } from "@/chat/files/chat-files";
import { hostStopText, sentByText } from "@/chat/host-run/text";
import { HISTORY_PAGE_SIZE } from "@/chat/message-pages";
import { displayTextOf, shareTextOf, shownRoleOf, voiceTranscriptOf } from "@/chat/message-parts";
import { isOwnPrompt, ownTextOf } from "@/chat/own-messages/own-text";
import { loadConfig } from "@/lib/config";
import { getClient } from "@/lib/lunora";

import type { ShownRow } from "./chunk-batcher";

/** A code for the app (`unreachable`), not a sentence. */
const ERROR_CODE = /^\w+$/u;

/** A failed reply with no words of its own says why: a turn that never reached its computer, for one. A code is for the app, not to read. */
const withFailure = (text: string, { error, hostStop, status }: { error?: string; hostStop?: HostStop; status: string }): string => {
    const stopText = hostStop === undefined ? undefined : hostStopText(hostStop);

    if (text === "" && stopText !== undefined) {
        return stopText;
    }

    if (text !== "" || status !== "failed" || !error || ERROR_CODE.test(error)) {
        return text;
    }

    return error;
};

/* eslint-disable no-underscore-dangle -- `_creationTime` is the Lunora document field, not a private one */
export const toRow = (
    message: {
        _creationTime: number;
        agentName?: string;
        error?: string;
        hostChanges?: AgentChanges;
        hostQuestions?: SavedHostQuestion[];
        hostSteers?: SavedHostSteer[];
        hostStop?: HostStop;
        id: string;
        parts: unknown[];
        role: string;
        status: string;
        userId?: string;
    },
    threadId: string,
    syncedAt: number,
    readerId: string | undefined,
): ShownRow => {
    const files = filesOf(message.parts, loadConfig().lunoraUrl, message.role);
    const voiceTranscript = voiceTranscriptOf(message.parts);
    const text = displayTextOf(message.parts, isFilePart);
    // Beside the agent's own words, never in them; with none, the reason is the row's text (`withFailure`).
    const origin = promptOriginOf(message.parts);
    const stopNote = text !== "" && message.hostStop !== undefined ? hostStopText(message.hostStop) ?? message.error : undefined;
    // A prompt that nobody typed says in the same place what sent it.
    const note = origin === undefined ? stopNote : sentByText(origin);

    return {
        createdAt: message._creationTime,
        ...files.length > 0 && { files },
        // Only the owner of the computer reads the files on it: a person the chat is shared with is shown none.
        ...message.hostChanges !== undefined && readerId !== undefined && message.userId === readerId && { hostChanges: message.hostChanges },
        ...message.hostQuestions !== undefined && message.hostQuestions.length > 0 && { hostQuestions: message.hostQuestions },
        ...message.hostSteers !== undefined && message.hostSteers.length > 0 && { hostSteers: message.hostSteers },
        id: message.id,
        ...hasClearDivider(message.parts) && { isClear: true as const },
        ...message.userId === DELETED_USER_MARKER && { isFromDeletedUser: true as const },
        ...isOwnPrompt(message, readerId) && { ownText: ownTextOf({ files, parts: message.parts, voiceTranscript }) },
        role: shownRoleOf(message),
        shareText: shareTextOf(message.parts),
        status: message.status,
        ...note !== undefined && { note },
        syncedAt,
        text: withFailure(text, message),
        threadId,
        updatedAt: message._creationTime,
        ...voiceTranscript !== undefined && { voiceTranscript },
    };
};
/* eslint-enable no-underscore-dangle */

/** One page of a chat's messages, from the newest when `cursor` is null: the read of the chat screen and of the list's read ahead. */
export const fetchMessagePage = (threadId: string, cursor: string | null, pageSize: number = HISTORY_PAGE_SIZE) =>
    getClient().query(api.chat.functions.getThreadUIMessages, {
        paginationOpts: { cursor, numItems: pageSize },
        threadId: threadId as Id<"threads">,
        withoutPatches: true,
    });

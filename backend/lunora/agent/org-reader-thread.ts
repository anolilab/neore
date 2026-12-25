/**
 * The thread row as an organization reader is sent it, and the anonymous skill ids (`org-reader-projection.ts`). Its own file, with no
 * backend imports, because `thread-read-access.ts` needs it and the rest of the projection reaches the tool rules, which reach it back.
 */
import { omit } from "../lib/collections";

/**
 * Owner configuration on the thread row. The owner's `userId` stays: the web app reads a thread without one as "send this viewer to
 * the public page". The title, mode, model, dates and branch state the chat view renders stay too.
 */
const THREAD_OWNER_KEYS = [
    "botId",
    "pinnedGoal",
    "capOrganizationId",
    "category",
    "createdBy",
    "customSystemPrompt",
    "dictationLanguage",
    "disabledConnectors",
    "enabledFeatures",
    "externalThreadId",
    "inputNeededUntil",
    "keepAfterMerge",
    "lastViewedAt",
    "messengerConnectionId",
    "orgShareId",
    "orgSharedWith",
    "organizationId",
    "permissionMode",
    "pinnedAt",
    "projectId",
    "publicAccessToken",
    "reasoningEffort",
    "runner",
    "shareCard",
    "snoozeChosenAt",
    "snoozedUntil",
    "snoozePullRequestSince",
    "snoozeWake",
    "source",
    "tagIds",
    "tags",
    "teamId",
    "workerPolicy",
] as const;

/**
 * A skill id as an organization reader is sent it: the same stable stand-in wherever the id appears (the participant list, the
 * thread's group chat, a message's speaker, a running reply's speaker), so a reader can still tell the participants apart and match
 * a reply to its participant, without the id naming the owner's skill.
 */
export const anonymousSkillId = (skillId: string): string => {
    let hash = 0x81_1c_9d_c5;

    for (let index = 0; index < skillId.length; index += 1) {
        hash = Math.imul(hash ^ (skillId.codePointAt(index) ?? 0), 0x01_00_01_93);
    }

    return `participant-${(hash >>> 0).toString(16)}`;
};

interface GroupChatLike {
    participants?: { skillId: string }[];
    synthesizerSkillId?: string;
}

export const orgReaderThread = <T extends object>(thread: T): T => {
    const stripped = omit(thread as Record<string, unknown>, [...THREAD_OWNER_KEYS]);
    // The model the chat is on is its content: the active agent stays when it is a model, not when it names a paired computer.
    const agent = (thread as { activeAgent?: { kind?: string } }).activeAgent;
    const groupChat = stripped["groupChat"] as GroupChatLike | undefined;

    if (agent?.kind === "model") {
        stripped["activeAgent"] = agent;
    }

    if (groupChat) {
        stripped["groupChat"] = {
            ...groupChat,
            ...(groupChat.participants && {
                participants: groupChat.participants.map((participant) => {
                    return { ...participant, skillId: anonymousSkillId(participant.skillId) };
                }),
            }),
            ...(groupChat.synthesizerSkillId !== undefined && { synthesizerSkillId: anonymousSkillId(groupChat.synthesizerSkillId) }),
        };
    }

    return stripped as T;
};

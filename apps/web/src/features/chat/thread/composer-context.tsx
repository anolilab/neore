"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";
import { FolderKanban } from "lucide-react";
import type { FC, ReactNode } from "react";
import { lazy, Suspense, useId } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { selectPendingSettings, useModelStore } from "@/features/chat/core/stores/model-store";
import { newChatTemporaryFields } from "@/features/chat/core/utils/new-chat-temporary";
import { useProject } from "@/features/projects/hooks/use-projects";
import { useCRPC } from "@/lib/lunora/crpc";

import ComposerAddToTask from "./composer-add-to-task";
import ComposerChip from "./composer-chip";
import DraftTaskHost from "./composer-draft-task";
import ComposerProjectHint from "./composer-project-hint";
import { DraftTaskOwnerContext } from "./draft-task-store";

const ComposerRunsOn = lazy(() => import("./composer-runs-on"));

/**
 * The new chat's row under the panel: the project, where it runs (Cloud, or an agent on a paired computer) and "Add to task".
 * The last two need an account, and where it runs is not offered for a temporary chat (a host chat is always kept).
 */
const NewChatContext: FC = () => {
    const { t } = useLingui();
    const { user } = useIsAnonymous();
    const { data: userSettings, isError: settingsFailed } = useUserSettings();
    const pendingSettings = useModelStore(selectPendingSettings);

    // Both chips need an account: until the session names a signed-in user (still loading, or its read failed), only the hint shows.
    if (user === undefined || user.isAnonymous === true) {
        return <ComposerProjectHint />;
    }

    // Until the settings have loaded, the default for new chats is unknown: a host start (always kept) or a project prefilled for
    // what turns out to be a temporary chat waits for it, unless an explicit choice on the composer already decides.
    // A failed read is an answer too: the send path then takes the default (not temporary, `newChatsTemporary === true` is false), so
    // the chips follow it and the send agrees with what they offered.
    const temporaryKnown = pendingSettings?.isTempChat !== undefined || userSettings !== undefined || settingsFailed;
    const temporary = newChatTemporaryFields(pendingSettings, userSettings?.newChatsTemporary === true) !== undefined;
    const projectId = pendingSettings?.projectId;

    return (
        <div aria-label={t`Context`} className="@container/context flex flex-wrap items-center gap-1.5" role="group">
            <ComposerProjectHint />
            {!temporary && (
                <Suspense fallback={null}>
                    <ComposerRunsOn disabled={!temporaryKnown} projectId={projectId} />
                </Suspense>
            )}
            {/* A temporary chat is filed in no project (its chip is hidden), so none goes with the draft. */}
            <ComposerAddToTask projectId={temporary ? undefined : projectId} ready={temporaryKnown} />
        </div>
    );
};

/** The project an existing chat is filed in, as a quiet chip. Nothing for a chat in no project. */
const ThreadProjectChip: FC<{ projectId: Id<"projects"> }> = ({ projectId }) => {
    const { t } = useLingui();
    const project = useProject(projectId);

    if (!project) {
        return null;
    }

    return (
        <div aria-label={t`Context`} className="flex flex-wrap items-center gap-1.5" role="group">
            <ComposerChip>
                <FolderKanban aria-hidden="true" className="size-3 shrink-0" />
                <span className="sr-only">{t`Project`}</span>
                <span className="truncate">{project.title}</span>
            </ComposerChip>
        </div>
    );
};

/**
 * What sits under the composer panel in a chat: where the chat is filed. A new chat offers the project its draft matches (a
 * choice); a chat that exists shows the project it is in. In a chat with neither, the row renders nothing and the panel hides it.
 * `busy` holds the new-chat choice back while the first message goes out. The choice is a text chat's, as it was before this row;
 * the project of a chat that exists shows in every mode (image, video, audio too).
 */
const ComposerContext: FC<{ busy: boolean; textMode: boolean }> = ({ busy, textMode }) => {
    const crpc = useCRPC();
    const { isNewThread, thread, threadId } = useChatThread();
    // This composer's id: its task requests and form are its own, so split panes never open the same form twice.
    const owner = useId();
    // The chat's own read, the query the chat context runs (no second request). The context falls back to the route's copy of
    // the chat when that read answers nothing; a chat deleted, or no longer shared, while open has no project to show.
    const { data: liveThread } = useQuery(
        crpc.chat.functions.getThread.queryOptions(threadId && !isNewThread ? { threadId: threadId as Id<"threads"> } : skipToken),
    );

    // The task form's host stays mounted whatever the row shows (another mode, a send in flight), so a prefill being read still opens.
    let row: ReactNode = null;

    if (isNewThread) {
        row = busy || !textMode ? null : <NewChatContext />;
    } else if (thread?.projectId && liveThread !== null) {
        row = <ThreadProjectChip projectId={thread.projectId as Id<"projects">} />;
    }

    return (
        <DraftTaskOwnerContext value={owner}>
            <DraftTaskHost owner={owner} />
            {row}
        </DraftTaskOwnerContext>
    );
};

export default ComposerContext;

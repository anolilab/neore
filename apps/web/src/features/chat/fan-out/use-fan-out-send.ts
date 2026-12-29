"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { MAX_HOST_PROMPT_CHARS } from "@neore/client-runtime";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { selectPendingSettings, useModelStore } from "@/features/chat/core/stores/model-store";
import { newChatTemporaryFields } from "@/features/chat/core/utils/new-chat-temporary";
import { startRefusalText } from "@/features/chat/host/start-refusal";
import { isDesktopNow } from "@/features/chat/split/desktop-layout";
import { openThreadBesideFocusedPane } from "@/features/chat/split/split-layout-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError, showInfo } from "@/lib/toast";

import { currentAccount, sameAccount } from "../thread/account-identity";
import { useDraftTaskStore } from "../thread/draft-task-store";
import { attemptFor, useFanOutStore } from "./fan-out-store";
import type { AgentOutcome } from "./start-several";
import { startSeveral } from "./start-several";

const LONG_TOAST_MS = 10_000;

const wait = async (ms: number): Promise<void> => {
    await new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** Opens each chat beside the one before. Answers whether all of them are on screen: panes the person has open are never closed for them. */
const openBeside = async (threadIds: ReadonlyArray<string>): Promise<boolean> => {
    let after = threadIds[0];

    for (const threadId of threadIds.slice(1)) {
        try {
            const result = await openThreadBesideFocusedPane(threadId, after);

            if (result !== "opened" && result !== "focused") {
                return false;
            }
        } catch {
            return false;
        }

        after = threadId;
    }

    return true;
};

/**
 * The new chat's send to several coding agents. `pick` is the choice as it holds for the draft on screen now: a temporary chat, another mode and another account
 * have none, and the composer then sends as it always does.
 */
const useFanOutSend = ({ isNewThread, isTextMode }: { isNewThread: boolean; isTextMode: boolean }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const stored = useFanOutStore((state) => state.pick);
    const isPicking = useFanOutStore((state) => state.isPicking);
    const epoch = useDraftTaskStore((state) => state.epoch);
    const userId = useAuthSession().data?.user?.id ?? "";
    const { data: userSettings } = useUserSettings();
    const pendingSettings = useModelStore(selectPendingSettings);
    const isTemporary = newChatTemporaryFields(pendingSettings, userSettings?.newChatsTemporary === true) !== undefined;
    const isOffered = isNewThread && isTextMode && !isTemporary;
    const pick = isOffered && sameAccount(stored?.account, { epoch, userId }) ? stored : undefined;
    // Never held for a reconnect, as a start of one agent is not: it would run at a time nobody chose, perhaps for another account.
    const { mutateAsync } = useMutation(crpc.acp.fan_out.startHostChat.mutationOptions({ networkMode: "always", retry: 0 }, { onlineOnly: true }));

    /** Why the draft cannot go to agents on a computer, said once here; `false` when it can. */
    const refuses = (draft: { hasFiles: boolean; text: string }): boolean => {
        if (draft.hasFiles) {
            showInfo(t`Coding agents on your computer take no files or linked chats from here. Remove them, or send to the cloud.`, { id: "fan-out-refused" });

            return true;
        }

        if (draft.text.length > MAX_HOST_PROMPT_CHARS) {
            showInfo(t`That message is too long to send from here.`, { id: "fan-out-refused" });

            return true;
        }

        return false;
    };

    const show = async (threadIds: ReadonlyArray<string>): Promise<void> => {
        const [first] = threadIds;

        if (first === undefined) {
            return;
        }

        await navigate({ params: { threadId: first }, to: "/chat/$threadId" });

        if (threadIds.length === 1) {
            return;
        }

        const inList = (): void => {
            showInfo(t`The other chats are in your chat list.`, { id: "fan-out-open" });
        };

        if (!isDesktopNow()) {
            inList();
        } else if (useUIStateStore.getState().preferences.splitViewEnabled === true) {
            if (!(await openBeside(threadIds))) {
                inList();
            }
        } else {
            showInfo(t`The other chats are in your chat list.`, {
                action: {
                    label: t`Show side by side`,
                    onClick: () => {
                        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
                        void openBeside(threadIds);
                    },
                },
                duration: LONG_TOAST_MS,
                id: "fan-out-open",
            });
        }
    };

    const tell = (outcomes: ReadonlyArray<AgentOutcome>): void => {
        const failed = outcomes.filter((outcome) => outcome.threadId === undefined);

        if (failed.length === 0) {
            return;
        }

        const reasons = failed.map(({ agent, error }) => `${agent.agentLabel}: ${startRefusalText(error, i18n)}`).join("\n");

        showError(
            t`${plural(failed.length, { one: "# agent was not started.", other: "# agents were not started." })} ${reasons} Your message is still in the new chat, for them alone.`,
            { duration: LONG_TOAST_MS, id: "fan-out-failed" },
        );
    };

    /**
     * Sends `text` to each agent. `composer.onAllSent` is told once all of them have it, before a chat opens, so the draft goes with the composer it is in.
     * Otherwise the draft stays, with the agents that do not have it still chosen: sent again as it is, it goes to them alone.
     */
    const send = async (text: string, draftFrom: DraftFrom | undefined, composer: { isStillHere: () => boolean; onAllSent: () => void }): Promise<void> => {
        if (pick === undefined) {
            return;
        }

        const projectId = pick.fixedProjectId ?? pendingSettings?.projectId;
        const { clientIds, fanOutId } = attemptFor(pick, text, projectId);
        const isCurrent = (): boolean => sameAccount(pick.account, currentAccount());
        const outcomes = await startSeveral(pick.agents, {
            isCurrent,
            onStarting: ({ agentLabel }, at) => useFanOutStore.setState({ active: { agentLabel, at, of: pick.agents.length } }),
            start: async ({ agentKey }) =>
                await mutateAsync({
                    agentKey,
                    clientId: clientIds[agentKey] ?? crypto.randomUUID(),
                    deviceId: pick.deviceId as Id<"devices">,
                    fanOutId,
                    folderId: pick.folderId,
                    text,
                    ...(draftFrom !== undefined && { draftFrom }),
                    ...(projectId !== undefined && { projectId: projectId as Id<"projects"> }),
                }),
            wait,
        });

        useFanOutStore.setState({ active: undefined });

        // Another account signed in meanwhile: what was started is in the first one's list, and nothing of it is this one's business.
        if (!isCurrent()) {
            return;
        }

        const missing = outcomes.filter((outcome) => outcome.threadId === undefined).map(({ agent }) => agent);

        useFanOutStore.setState(missing.length === 0 ? { attempt: undefined, pick: undefined } : { pick: { ...pick, agents: missing } });
        tell(outcomes);

        const threadIds = outcomes.flatMap(({ threadId }) => (threadId === undefined ? [] : [threadId]));

        if (composer.isStillHere()) {
            if (missing.length === 0) {
                composer.onAllSent();
            }

            await show(threadIds);
        } else if (threadIds.length > 0) {
            // Somebody who went to another chat meanwhile is not taken away from it.
            showInfo(t`Your agents were started. Their chats are in your chat list.`, { id: "fan-out-open" });
        }
    };

    return { hasBar: isOffered && (isPicking || pick !== undefined), pick, projectId: pendingSettings?.projectId, refuses, send };
};

export default useFanOutSend;

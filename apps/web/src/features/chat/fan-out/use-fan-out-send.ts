"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { MAX_HOST_PROMPT_CHARS, pullRequestOfLines } from "@neore/client-runtime";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { selectPendingSettings, useModelStore } from "@/features/chat/core/stores/model-store";
import { newChatTemporaryFields } from "@/features/chat/core/utils/new-chat-temporary";
import { startRefusalText } from "@/features/chat/host/start-refusal";
import { isDesktopNow } from "@/features/chat/split/desktop-layout";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError, showInfo } from "@/lib/toast";

import { currentAccount, sameAccount } from "../thread/account-identity";
import { useDraftTaskStore } from "../thread/draft-task-store";
import { attemptFor, dropFanOut, fanOutKey, fanOutName, useFanOutStore } from "./fan-out-store";
import { openSideBySide } from "./open-side-by-side";
import type { AgentOutcome } from "./start-several";
import { startSeveral } from "./start-several";

const LONG_TOAST_MS = 10_000;
const TOAST_ID = "fan-out-open";

const wait = async (ms: number): Promise<void> => {
    await new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** The new chat's draft, for somebody who left it before its message had gone out: left behind it would be sent again, to the cloud. */
const removeSentDraft = async (text: string, userId: string): Promise<void> => {
    try {
        const { removeSentNewChatDraft } = await import("@/features/chat/split/stored-drafts");

        removeSentNewChatDraft(userId, text);
    } catch {
        // The chunk did not load: this page stores no draft.
    }
};

/**
 * The new chat's send to several coding agents. `pick` is the choice as it holds for the draft on screen now: a temporary chat, another mode and another account
 * have none, nor has a text that sends itself from outside the page, and the composer then sends as it always does.
 */
const useFanOutSend = ({ isNewThread, isTextMode, text: draft }: { isNewThread: boolean; isTextMode: boolean; text: string }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const stored = useFanOutStore((state) => state.pick);
    const isPicking = useFanOutStore((state) => state.isPicking);
    const cloudText = useFanOutStore((state) => state.cloudText);
    const epoch = useDraftTaskStore((state) => state.epoch);
    const userId = useAuthSession().data?.user?.id ?? "";
    const { data: userSettings } = useUserSettings();
    const pendingSettings = useModelStore(selectPendingSettings);
    const isTemporary = newChatTemporaryFields(pendingSettings, userSettings?.newChatsTemporary === true) !== undefined;
    const isOffered = isNewThread && isTextMode && !isTemporary;
    const isForCloud = cloudText !== undefined && cloudText === draft;
    const pick = isOffered && !isForCloud && sameAccount(stored?.account, { epoch, userId }) ? stored : undefined;

    // Sent or edited: the next text is the person's own, also when it reads the same.
    useEffect(() => {
        if (cloudText !== undefined && !isForCloud) {
            useFanOutStore.setState({ cloudText: undefined });
        }
    }, [cloudText, isForCloud]);

    // Never held for a reconnect, as a start of one agent is not: it would run at a time nobody chose, perhaps for another account.
    const { mutateAsync } = useMutation(crpc.acp.fan_out.startHostChat.mutationOptions({ networkMode: "always", retry: 0 }, { onlineOnly: true }));

    /** Why the draft cannot go to agents on a computer, said once here; `false` when it can. */
    const refuses = ({ hasFiles, text }: { hasFiles: boolean; text: string }): boolean => {
        if (hasFiles) {
            showInfo(t`Coding agents on your computer take no files or linked chats from here. Remove them, or send to the cloud.`, { id: "fan-out-refused" });

            return true;
        }

        if (text.length > MAX_HOST_PROMPT_CHARS) {
            showInfo(t`That message is too long to send from here.`, { id: "fan-out-refused" });

            return true;
        }

        return false;
    };

    const show = async (threadIds: readonly [string, ...string[]], isCurrent: () => boolean): Promise<void> => {
        const [first, ...others] = threadIds;
        const isDesktop = isDesktopNow();
        const isSplitViewOn = useUIStateStore.getState().preferences.splitViewEnabled === true;
        const inList = (): void => {
            showInfo(t`The other chats are in your chat list.`, { id: TOAST_ID });
        };
        const openAll = async (): Promise<void> => {
            const areShown = await openSideBySide(threadIds);

            await navigate({ params: { threadId: first }, search: {}, to: "/chat/$threadId" });

            if (!areShown) {
                inList();
            }
        };

        if (others.length > 0 && isDesktop && isSplitViewOn) {
            await openAll();

            return;
        }

        await navigate({ params: { threadId: first }, search: {}, to: "/chat/$threadId" });

        if (others.length === 0) {
            return;
        }

        if (!isDesktop) {
            inList();

            return;
        }

        showInfo(t`The other chats are in your chat list.`, {
            action: {
                label: t`Show side by side`,
                onClick: () => {
                    // The notice can outlive the account it is about.
                    if (!isCurrent()) {
                        return;
                    }

                    useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
                    void openAll();
                },
            },
            duration: LONG_TOAST_MS,
            id: TOAST_ID,
        });
    };

    const tell = (failed: ReadonlyArray<AgentOutcome>): void => {
        const refused = failed.filter(({ isUnanswered }) => isUnanswered !== true);
        const unanswered = failed.filter(({ isUnanswered }) => isUnanswered === true);
        const parts: string[] = [];

        if (refused.length > 0) {
            const reasons = refused.map(({ agent, error }) => `${fanOutName(agent)}: ${startRefusalText(error, i18n)}`).join(" ");

            parts.push(t`${plural(refused.length, { one: "# agent was not started.", other: "# agents were not started." })} ${reasons}`);
        }

        if (unanswered.length > 0) {
            const names = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(unanswered.map(({ agent }) => fanOutName(agent)));

            parts.push(t`No answer came about ${names}, so it is not known whether the start went through. Sending again starts nobody twice.`);
        }

        parts.push(t`Your message is still in the new chat, for these agents alone.`);
        showError(parts.join(" "), { duration: LONG_TOAST_MS, id: "fan-out-failed" });
    };

    /**
     * Sends `text` to each agent. `composer.onAllSent` is told once all of them have it, before a chat opens, so the draft goes with the composer it is in.
     * Otherwise the draft stays, with the agents that do not have it still chosen: sent again as it is, it goes to them alone.
     */
    const send = async (
        text: string,
        { draftFrom, isTyped }: { draftFrom: DraftFrom | undefined; isTyped: boolean },
        composer: { isStillHere: () => boolean; onAllSent: () => void },
    ): Promise<void> => {
        if (pick === undefined) {
            return;
        }

        const newChatProjectId = pendingSettings?.projectId;
        // Chosen for a computer limited to some projects, while the new chat had the project it has now. Another one since is what the person wants, and the
        // start is refused when the computer may not be used for it.
        const projectId = newChatProjectId === pick.newChatProjectId ? (pick.fixedProjectId ?? newChatProjectId) : newChatProjectId;
        const attempt = attemptFor(pick, text, projectId);
        const { clientIds, fanOutId } = attempt;
        const isCurrent = (): boolean => sameAccount(pick.account, currentAccount());
        const outcomes = await startSeveral(pick.agents, {
            isCurrent,
            onStarting: (agent, at) => useFanOutStore.setState({ active: { agentLabel: fanOutName(agent), at, of: pick.agents.length } }),
            start: async (agent) =>
                await mutateAsync({
                    agentKey: agent.agentKey,
                    clientId: clientIds[fanOutKey(agent)] as string,
                    deviceId: pick.deviceId as Id<"devices">,
                    fanOutId,
                    folderId: pick.folderId,
                    text,
                    ...(agent.model !== undefined && { model: { optionId: agent.model.optionId, valueId: agent.model.valueId } }),
                    ...(draftFrom !== undefined && { draftFrom }),
                    ...(pullRequestOfLines(text) !== undefined && { taint: "web" }),
                    ...(isTyped && { typed: true }),
                    ...(projectId !== undefined && { projectId: projectId as Id<"projects"> }),
                }),
            wait,
        });

        useFanOutStore.setState({ active: undefined });

        // Another account signed in meanwhile: what was started is in the first one's list, and nothing of it is this one's business.
        if (!isCurrent()) {
            return;
        }

        const failed = outcomes.filter((outcome) => outcome.threadId === undefined);
        const missing = failed.map(({ agent }) => agent);

        if (failed.length === 0) {
            dropFanOut();
        } else {
            useFanOutStore.setState({
                attempt: { ...attempt, clientIds: Object.fromEntries(missing.map((agent) => [fanOutKey(agent), clientIds[fanOutKey(agent)] as string])) },
                pick: { ...pick, agents: missing },
            });
            tell(failed);
        }

        const [first, ...others] = outcomes.flatMap(({ threadId }) => (threadId === undefined ? [] : [threadId]));
        const isHere = composer.isStillHere();

        if (failed.length === 0) {
            if (isHere) {
                composer.onAllSent();
            } else {
                await removeSentDraft(text, pick.account.userId);
            }
        }

        if (first === undefined) {
            return;
        }

        if (isHere) {
            await show([first, ...others], isCurrent);
        } else {
            // Somebody who went to another chat meanwhile is not taken away from it.
            showInfo(t`Your agents were started. Their chats are in your chat list.`, { id: TOAST_ID });
        }
    };

    return { hasBar: isOffered && (isPicking || pick !== undefined), pick, projectId: pendingSettings?.projectId, refuses, send };
};

export default useFanOutSend;

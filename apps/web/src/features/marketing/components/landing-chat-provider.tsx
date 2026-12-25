"use client";

/**
 * LandingChatProvider - Minimal chat context for landing page
 *
 * Provides the same context interface as ChatProvider but for landing page use.
 * Simulates a "new thread" state so chat components can be reused.
 * Provides all 4 split contexts so slice hooks work correctly.
 */

import { useLingui } from "@lingui/react/macro";
import { ANONYMOUS_FREE_MODEL, DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useMemo } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import type {
    ChatActionsContextValue,
    ChatMessagesContextValue,
    ChatStreamingContextValue,
    ChatThreadContextValue,
} from "@/features/chat/core/context/chat-context";
import ChatContextProviders from "@/features/chat/core/context/chat-context-providers";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { ModelId } from "@/features/chat/core/stores/model-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { handOffTask, signUpForTaskHref } from "@/features/tasks/lib/task-hand-off";
import { browserTimeZone } from "@/features/time-zone/lib/zones";
import { useLunora } from "@/lib/lunora/crpc";
import { showInfo } from "@/lib/toast";

import type { When } from "../landing-chat/hero-schedule";
import { cronFor } from "../landing-chat/hero-schedule";
import { trackPublicClick } from "../lib/public-clicks";
import { handOffLandingMessage } from "../stores/landing-store";

const EMPTY_MESSAGES: [] = [];

// Module-level so their identity never changes: they are inlined into context values.
const noop = async () => {};
const noopSync = () => {};

// Neither depends on props or state, so they live outside the component: a
// `useMemo` with an empty dependency array is not a stability guarantee.
const MESSAGES_VALUE: ChatMessagesContextValue = {
    isEmpty: true,
    loadMore: noopSync,
    messages: EMPTY_MESSAGES,
    messagesReady: true,
    messagesStatus: "Exhausted",
};

const STREAMING_VALUE: ChatStreamingContextValue = {
    activeStreamId: null,
    // The landing page never streams, so there is no gateway session to point at.
    gatewayUrl: null,
    isLocalModel: false,
    isLocalStreaming: false,
    localWait: undefined,
    isMediaRunStoppable: false,
    isStreaming: false,
    isThreadStreaming: false,
    streamingMessageId: null,
    streamToken: null,
};

interface LandingChatProviderProps {
    children: ReactNode;
    /** When a text is to be done. Any time but `now` makes it a task instead of a chat. */
    when?: When;
}

/**
 * Provides a minimal chat context for landing page components.
 * Allows reusing chat components like model selector without a real thread.
 */
const LandingChatProvider = ({ children, when = "now" }: LandingChatProviderProps) => {
    const lunora = useLunora();
    const navigate = useNavigate();
    const { mustSignIn, signUpHref } = useInviteOnly();
    const { data: sessionData, error: sessionError, isPending: isSessionPending } = useAuthSession();
    // Only an answered read says so: while it is unknown, the tasks page finds out.
    const needsAccount = !isSessionPending && !sessionError && (!sessionData?.user || sessionData.user.isAnonymous === true);
    const { t } = useLingui();
    const selectedModel = useModelStore((state) => state.selectedModel);

    // Model - use selected model from store or default
    const model: ModelId = selectedModel ?? DEFAULT_CHAT_MODEL;

    const threadValue = useMemo((): ChatThreadContextValue => {
        return {
            isNewThread: true,
            model,
            thread: null,
            threadId: undefined,
        };
    }, [model]);

    const actionsValue = useMemo((): ChatActionsContextValue => {
        return {
            cancelStream: noop,
            capabilities: {
                attachments: true,
                cancel: false,
                copy: false,
                dictation: false,
                edit: false,
                reload: false,
                speak: false,
            },
            clearError: noopSync,
            copyMessage: noopSync,
            editMessage: async () => false,
            error: null,
            jwtToken: "",
            lunora,
            regenerate: async () => undefined,
            reloadMessage: async () => undefined,
            // The landing page has no thread to send in: the text goes to a new chat as its draft, in the picked mode and model.
            sendMessage: async (text, attachments, options) => {
                const { setComposerText, setIsSubmitting } = useChatUIStore.getState();
                const { newThreadMode, selectedModel: picked, userChangedModel } = useModelStore.getState();

                setComposerText(text);
                setIsSubmitting(false);

                if (when !== "now" && newThreadMode === "text") {
                    if (attachments?.length || text.trim() === "") {
                        showInfo(t`A task needs words and cannot take files. Pick “Now” to send a file.`);

                        return { refused: false, started: false };
                    }

                    trackPublicClick("task");

                    try {
                        handOffTask({
                            cronExpression: cronFor(when),
                            instructions: text,
                            timezone: browserTimeZone(),
                            // A guest's chats run on the free model whatever they pick: that is not a choice to keep.
                            ...(userChangedModel && picked !== ANONYMOUS_FREE_MODEL && { model: picked }),
                        });
                    } catch {
                        // No storage: the tasks page opens without the form, and the text is still in the composer.
                    }

                    if (needsAccount) {
                        await navigate({ href: signUpForTaskHref(signUpHref) });
                    } else {
                        await navigate({ to: "/tasks" });
                    }

                    return { refused: false, started: false };
                }

                trackPublicClick("message");

                // The signed-out chat reads the draft alone; a hand-off left unread there would come back after sign-in.
                if (!mustSignIn) {
                    try {
                        handOffLandingMessage(text, options?.draftFrom);
                    } catch {
                        // No sessionStorage: the draft is still in the composer.
                    }
                }

                await navigate({ search: mustSignIn ? {} : { initialMessage: true }, to: "/chat" });

                return { refused: false, started: false };
            },
        };
    }, [lunora, mustSignIn, navigate, needsAccount, signUpHref, t, when]);

    return (
        <ChatContextProviders actions={actionsValue} messages={MESSAGES_VALUE} streaming={STREAMING_VALUE} thread={threadValue}>
            {children}
        </ChatContextProviders>
    );
};

export default LandingChatProvider;

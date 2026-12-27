import { stripHiddenText } from "@neore/ai/utils";
import { splitAttachedParts } from "@neore/backend/attached-parts";
import { withUnlockProofBody } from "@neore/client-runtime";
import type { Dispatch, RefObject, SetStateAction } from "react";

import type useLocalModelTurn from "@/features/local-models/hooks/use-local-model-turn";
import { savedPromptImages } from "@/features/local-models/lib/prompt-images";
import type { UIMessage } from "@/lib/agent";
import { trackEvent } from "@/lib/analytics";

import { fetchWithDeadline } from "../lib/fetch-with-deadline";
import { useModelStore } from "../stores/model-store";
import { clearSendStarting, markSendStarting } from "../utils/send-in-flight";
import type { ChangedSettings, ChatActionBase } from "./chat-action-shared";
import { afterLastContextReset, localModelError, unhiding, withoutMessage } from "./chat-action-shared";
import type { ThreadData, ThreadRow } from "./chat-context-types";
import type { GatewayErrorBody, GatewayInfo } from "./chat-gateway";
import { CHAT_EDIT_URL, CHAT_STREAM_URL, gatewayError, validateGatewayUrl } from "./chat-gateway";
import type { KickOffMedia } from "./media-kickoff";

interface BranchActionEnv extends ChatActionBase {
    isAuthenticated: boolean;
    localTarget: ReturnType<typeof useLocalModelTurn>["target"];
    sendLocalTurn: ReturnType<typeof useLocalModelTurn>["send"];
    setHiddenMessageIds: Dispatch<SetStateAction<Set<string>>>;
    startTurn: () => number;
    threadDataRef: RefObject<ThreadRow | null | undefined>;
}

export interface ReloadMessageEnv extends BranchActionEnv {
    defaultLanguage: string;
    getChangedSettings: (currentThreadData: ThreadData | ThreadRow | null | undefined) => ChangedSettings | null;
    kickOffMedia: KickOffMedia;
    model: string;
    setGatewayInfo: Dispatch<SetStateAction<GatewayInfo>>;
    turnRef: RefObject<number>;
}

export interface EditMessageEnv extends BranchActionEnv {
    setOptimisticMessages: Dispatch<SetStateAction<UIMessage[]>>;
}

const reloadMessageOnce = async (env: ReloadMessageEnv, messageId: string) => {
    const {
        authHeader,
        defaultLanguage,
        getChangedSettings,
        handleError,
        isAuthenticated,
        kickOffMedia,
        localTarget,
        messagesRef,
        model,
        sendLocalTurn,
        setError,
        setGatewayInfo,
        setHiddenMessageIds,
        setIsRegenerating,
        startTurn,
        streamingMessageRef,
        threadDataRef,
        threadId,
        turnRef,
    } = env;

    // Clear any previous error when retrying
    setError(null);

    if (!threadId || !isAuthenticated) {
        return undefined;
    }

    // Through the ref, so the actions context (every message row reads it)
    // does not change on every message update.
    const currentMessages = messagesRef.current;
    const messageIndex = currentMessages.findIndex((m) => m.id === messageId);

    if (messageIndex === -1) {
        return undefined;
    }

    let userMessageIndex = -1;

    for (let i = messageIndex - 1; i >= 0; i -= 1) {
        if (currentMessages[i]?.role === "user") {
            userMessageIndex = i;
            break;
        }
    }

    // The prompt is on a page that is not loaded: nothing to ask again from here. `false` tells the caller, so it can say so.
    if (userMessageIndex === -1) {
        return false;
    }

    const userMessage = currentMessages[userMessageIndex];

    if (!userMessage) {
        return undefined;
    }

    // A local reply continues only on the model that wrote it: the browser cannot send it to the gateway or to another model.
    // A saved reply records the bare local model id, which is what the selected local target names.
    const failedMessage = currentMessages[messageIndex];

    if (failedMessage?.localReply === true && (!localTarget || (failedMessage.model !== undefined && failedMessage.model !== localTarget.modelId))) {
        return "model-unavailable";
    }

    const turn = startTurn();

    // Optimistically hide all messages after the user message
    const messagesToHide = currentMessages.slice(userMessageIndex + 1).map((m) => m.id);

    if (messagesToHide.length > 0) {
        setHiddenMessageIds((previous) => {
            const next = new Set(previous);

            for (const id of messagesToHide) {
                next.add(id);
            }

            return next;
        });
    }

    // A local model regenerates in the browser; the reply is saved as a sibling.
    if (localTarget) {
        await sendLocalTurn({
            branch: { kind: "regenerate", messageId: userMessage.id },
            history: afterLastContextReset(currentMessages.slice(0, userMessageIndex)),
            images: savedPromptImages(userMessage.parts),
            onNotSaved: (message) => {
                setHiddenMessageIds(unhiding(messagesToHide));

                if (message) {
                    handleError(localModelError(message));
                }
            },
            onSaved: ({ message }) => {
                trackEvent("message_regenerated", { model });

                if (message) {
                    handleError(localModelError(message));
                }
            },
            prompt: userMessage.text,
            systemPrompt: threadDataRef.current?.customSystemPrompt,
            threadId,
        });

        return true;
    }

    // Set optimistic regenerating state to show "Thinking..." immediately
    setIsRegenerating(true);
    // The request is a send of the chat that has begun and whose reply is not known yet (a media reply has no stream to show it): what
    // waits for the chat's sends to settle (the queue, the tab-wide sender of queued messages) waits for it.
    markSendStarting(threadId);

    try {
        // Only send settings that have changed from cached values
        const changedSettings = getChangedSettings(threadDataRef.current);

        const reloadMode = useModelStore.getState().getComposerMode(threadId || undefined);
        const requestBody: Record<string, unknown> = {
            language: defaultLanguage,
            mode: reloadMode,
            model,
            parentId: userMessage.id,
            prompt: userMessage.text,
            regenerate: true,
            threadId,
        };

        if (changedSettings) {
            Object.assign(requestBody, changedSettings);
        }

        const response = await fetchWithDeadline(CHAT_STREAM_URL, {
            body: JSON.stringify(withUnlockProofBody(requestBody, threadId)),
            headers: {
                "Content-Type": "application/json",
                ...authHeader(),
            },
            method: "POST",
        });

        if (!response.ok) {
            const errorData = (await response.json().catch(() => {
                return {};
            })) as GatewayErrorBody;

            throw gatewayError(response.status, errorData);
        }

        const data = (await response.json()) as {
            contentType?: "text" | "image" | "audio" | "video";
            gatewayUrl?: string;
            messageId?: string;
            streamId?: string | null;
            streamingConfig?: { contentType: string; imageSize?: string; model: string };
            streamToken?: string;
            threadId?: string;
        };

        if (data.messageId && data.threadId) {
            streamingMessageRef.current = { messageId: data.messageId, threadId: data.threadId };
            trackEvent("message_regenerated", { model });

            // The regenerated reply's own stream, as after a send — never the previous one.
            if (turn === turnRef.current && data.streamId && data.streamToken) {
                setGatewayInfo({ gatewayUrl: validateGatewayUrl(data.gatewayUrl), streamId: data.streamId, streamToken: data.streamToken });
            }

            // Media has no text stream: the reply is generated by `/chat/media`,
            // as after a send, and shows its own pending placeholder.
            if (data.contentType && data.contentType !== "text" && data.streamingConfig) {
                setIsRegenerating(false);

                void kickOffMedia({ messageId: data.messageId, streamingConfig: data.streamingConfig, threadId: data.threadId }, undefined, turn);
            }
        }
    } catch (error_) {
        // Restore hidden messages and clear regenerating state on error
        setIsRegenerating(false);

        if (messagesToHide.length > 0) {
            setHiddenMessageIds(unhiding(messagesToHide));
        }

        handleError(error_);
    } finally {
        clearSendStarting(threadId);
    }

    return true;
};

/** Replies whose Continue or Regenerate is running: a second click on the same reply is not a second turn. */
const reloadsInFlight = new Set<string>();

/** The body of the provider's `reloadMessage`: regenerates the reply after `messageId` as a sibling. */
export const runReloadMessage = async (env: ReloadMessageEnv, messageId: string) => {
    if (reloadsInFlight.has(messageId)) {
        return undefined;
    }

    reloadsInFlight.add(messageId);

    try {
        return await reloadMessageOnce(env, messageId);
    } finally {
        reloadsInFlight.delete(messageId);
    }
};

/**
 * The body of the provider's `editMessage`: replaces the user message `messageId` and answers the new text as a sibling branch. `false`
 * when the edit was not taken, so its text must be kept.
 */
export const runEditMessage = async (env: EditMessageEnv, messageId: string, rawText: string): Promise<boolean> => {
    const {
        authHeader,
        handleError,
        isAuthenticated,
        localTarget,
        messagesRef,
        sendLocalTurn,
        setError,
        setHiddenMessageIds,
        setIsRegenerating,
        setOptimisticMessages,
        startTurn,
        streamingMessageRef,
        threadDataRef,
        threadId,
    } = env;

    // Clear any previous error when editing
    setError(null);

    if (!threadId || !isAuthenticated) {
        return false;
    }

    // The local branch never reaches the server's filter, so hidden characters leave the edit before either branch sees it.
    const { removed, text: newText } = stripHiddenText(rawText);

    // Only hidden characters is not a message (the server refuses it the same way).
    if (removed > 0 && newText.trim() === "") {
        return false;
    }

    const currentMessages = messagesRef.current;
    const messageIndex = currentMessages.findIndex((m) => m.id === messageId);

    if (messageIndex === -1) {
        return false;
    }

    const message = currentMessages[messageIndex];

    if (!message || message.role !== "user") {
        return false;
    }

    startTurn();

    // Optimistically hide all messages after the edited message and show "Thinking..."
    const messagesToHide = currentMessages.slice(messageIndex + 1).map((m) => m.id);

    if (messagesToHide.length > 0) {
        setHiddenMessageIds((previous) => {
            const next = new Set(previous);

            for (const id of messagesToHide) {
                next.add(id);
            }

            return next;
        });
    }

    // A local model answers the edit in the browser; prompt and reply are saved as a sibling branch.
    if (localTarget) {
        const optimisticId = `optimistic-edit-${Date.now()}`;
        // What is attached stays with the prompt (the backend keeps it on the saved row): the reply is asked with its text.
        const { attached } = splitAttachedParts<UIMessage["parts"][number]>(message.parts);
        const attachedText = attached.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");

        const optimisticEdit: UIMessage = {
            _creationTime: Date.now(),
            id: optimisticId,
            key: optimisticId,
            order: Number.MAX_SAFE_INTEGER,
            parts: [...attached, { text: newText, type: "text" }],
            role: "user",
            status: "pending",
            stepOrder: 0,
            text: newText,
        };

        setOptimisticMessages((previous) => [...previous, optimisticEdit]);

        let isSaved = false;

        await sendLocalTurn({
            attachedText,
            branch: { kind: "edit", messageId },
            history: afterLastContextReset(currentMessages.slice(0, messageIndex)),
            // The edited prompt keeps the original's images, here and where it is saved.
            images: savedPromptImages(message.parts),
            onNotSaved: (notSaved) => {
                setOptimisticMessages(withoutMessage(optimisticId));
                setHiddenMessageIds(unhiding(messagesToHide));

                if (notSaved) {
                    handleError(localModelError(notSaved));
                }
            },
            onSaved: ({ message: saveWarning }) => {
                isSaved = true;
                trackEvent("message_edited", {});

                if (saveWarning) {
                    handleError(localModelError(saveWarning));
                }
            },
            prompt: newText,
            systemPrompt: threadDataRef.current?.customSystemPrompt,
            threadId,
        });

        return isSaved;
    }

    setIsRegenerating(true);

    try {
        const requestBody = {
            content: [{ text: newText, type: "text" as const }],
            messageId,
            // Routes the edit to the thread owner's shard (a shared thread lives there).
            threadId,
        };

        const response = await fetchWithDeadline(CHAT_EDIT_URL, {
            body: JSON.stringify(withUnlockProofBody(requestBody, threadId)),
            headers: {
                "Content-Type": "application/json",
                ...authHeader(),
            },
            method: "POST",
        });

        if (!response.ok) {
            const errorData = (await response.json().catch(() => {
                return {};
            })) as GatewayErrorBody;

            throw gatewayError(response.status, errorData);
        }

        const data = (await response.json()) as { messageId?: string; threadId?: string };

        if (data.messageId && data.threadId) {
            streamingMessageRef.current = { messageId: data.messageId, threadId: data.threadId };
            trackEvent("message_edited", {});
        }

        return true;
    } catch (error_) {
        // Restore hidden messages and clear regenerating state on error
        setIsRegenerating(false);

        if (messagesToHide.length > 0) {
            setHiddenMessageIds(unhiding(messagesToHide));
        }

        handleError(error_);

        return false;
    }
};

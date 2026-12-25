"use client";

import { useLingui } from "@lingui/react/macro";
import { isCustomModelId } from "@neore/ai/models";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import type { DraftOrigin } from "@/features/chat/core/utils/draft-origin";
import { draftFromField } from "@/features/chat/core/utils/draft-origin";
import type { NewChatTemporaryFields } from "@/features/chat/core/utils/new-chat-temporary";
import type { LocalModelTarget } from "@/features/settings/lib/custom-models";
import { findLocalModelTarget } from "@/features/settings/lib/custom-models";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";
import { readNativeInferenceServers } from "@/lib/native/device-bridge";
import { acquireUnloadGuard } from "@/lib/unload-guard";

import type { LatestPerFrame } from "../lib/latest-per-frame";
import { createLatestPerFrame } from "../lib/latest-per-frame";
import { describeLocalError } from "../lib/local-errors";
import { currentBaseUrl, isNetworkServer, liveBaseUrl } from "../lib/network-servers";
import type { LocalWait } from "../lib/openai-sse";
import { isReplyStopKind } from "../lib/reply-guard";
import type { HistoryMessage } from "../lib/run-local-turn";
import { runLocalTurn } from "../lib/run-local-turn";

export interface LocalTurnSendOptions {
    /** Text attached to the prompt an edit replaces: the model reads it, and the backend keeps it with the edited prompt. */
    attachedText?: string;

    /**
     * Regenerate the reply to prompt `messageId`, or answer an edit of it. The
     * backend saves either as a sibling branch, as the gateway path does.
     */
    branch?: { kind: "edit" | "regenerate"; messageId: string };
    /** The draft's not-typed mark (`draft-origin.ts`), saved on the prompt. */
    draftFrom?: DraftOrigin;
    /** The uploaded files of `images`, saved on the prompt. A regenerate or an edit names none: the prompt's own stay on it. */
    fileIds?: ReadonlyArray<string>;
    /** The conversation BEFORE this prompt. */
    history: ReadonlyArray<HistoryMessage>;
    /** The prompt's images: files of this browser, or links to stored ones. */
    images?: ReadonlyArray<Blob | string>;
    language?: string;
    /** Never reached the model (or stopped before a token): the caller restores the composer. */
    onNotSaved: (message: string | undefined) => void;
    /** The turn is persisted; `isNewThread` when this send created the thread. */
    onSaved: (result: { isNewThread: boolean; message: string | undefined; threadId: string }) => void;
    prompt: string;
    systemPrompt?: string;
    /** Set only for a turn that creates the thread: the new chat's temporary choice. */
    temporary?: NewChatTemporaryFields;
    threadId: string | undefined;
}

export interface LocalModelTurn {
    /** Stop the in-flight local stream. `false` when none is running. */
    cancel: () => boolean;
    isStreaming: boolean;
    send: (options: LocalTurnSendOptions) => Promise<void>;
    /** The assistant reply while it streams (and until its saved row replaces it). */
    streamingMessage: UIMessage | null;
    /** The thread the running turn was sent in; unset when none runs or the turn creates its thread. */
    streamingThreadId: string | undefined;
    /** Set when `model` runs on a `local-browser` endpoint; `undefined` for the gateway path. */
    target: LocalModelTarget | undefined;
    /** What the running turn waits for before the model answers. */
    wait: LocalWait | undefined;
}

interface LiveReply {
    persistedId?: string;
    reasoning: string;
    /** The send that owns this reply; a frame queued by an older send never writes into it. */
    sendId: number;
    startedAt: number;
    text: string;
    /** The thread the turn was sent in; unset for a turn that creates its thread. */
    threadId?: string;
    /** Set while the request waits for a server on the network. */
    wait?: LocalWait;
}

/** The local model `model` runs on, or `undefined` when its turns go through the gateway. */
export const useLocalModelTarget = (model: string): LocalModelTarget | undefined => {
    const crpc = useCRPC();
    const { isAnonymous } = useIsAnonymous();
    // Only a `custom:` model can be local; every other chat skips the query.
    const { data: providers } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions(isCustomModelId(model) && !isAnonymous ? {} : skipToken));

    const saved = useMemo(() => findLocalModelTarget(providers, model), [providers, model]);
    // The app may have moved its address since the endpoint was saved: another program can hold the port after a restart.
    const { data: origin } = useQuery({
        queryFn:
            saved && isNetworkServer(saved.baseUrl)
                ? async () => {
                      const offered = await readNativeInferenceServers();

                      return offered?.origin ?? null;
                  }
                : skipToken,
        queryKey: ["local-models", "network-origin"],
        retry: false,
        staleTime: 30_000,
    });

    return useMemo(() => saved && { ...saved, baseUrl: currentBaseUrl(saved.baseUrl, origin ?? undefined) }, [origin, saved]);
};

/**
 * The browser path for `local-browser` models: stream from the user's own
 * Ollama / LM Studio, show the reply as it arrives, then persist the turn via
 * `chat_local_models.saveLocalTurn`. Everything else about a chat — the
 * gateway, the agent loop, tools — is skipped, because none of it can reach
 * the user's machine.
 *
 * `savedMessageIds` is the thread's loaded message ids; the live reply is
 * dropped once its saved row is among them, so there is no flash between the
 * two.
 */
const useLocalModelTurn = (model: string, savedMessageIds: ReadonlySet<string>): LocalModelTurn => {
    const { i18n } = useLingui();
    const crpc = useCRPC();
    const { mutateAsync: saveLocalTurn } = useMutation(crpc.chat.local_models.saveLocalTurn.mutationOptions());
    const target = useLocalModelTarget(model);
    const [live, setLive] = useState<LiveReply | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const lastSendIdRef = useRef(0);
    // The running send's queued frame, cancelled when a newer send takes over the live reply.
    const pendingUpdateRef = useRef<LatestPerFrame<{ reasoning: string; text: string }> | null>(null);

    // Drop the live copy once the subscription delivered the saved row.
    useEffect(() => {
        if (live?.persistedId && savedMessageIds.has(live.persistedId)) {
            setLive(null);
        }
    }, [live?.persistedId, savedMessageIds]);

    const cancel = useCallback(() => {
        if (!abortRef.current) {
            return false;
        }

        abortRef.current.abort();

        return true;
    }, []);

    const send = useCallback(
        async ({
            attachedText,
            branch,
            draftFrom,
            fileIds,
            history,
            images,
            language,
            onNotSaved,
            onSaved,
            prompt,
            systemPrompt,
            temporary,
            threadId,
        }: LocalTurnSendOptions) => {
            if (!target) {
                return;
            }

            const controller = new AbortController();

            abortRef.current = controller;
            lastSendIdRef.current += 1;

            const sendId = lastSendIdRef.current;

            setLive({ reasoning: "", sendId, startedAt: Date.now(), text: "", ...(threadId && { threadId }) });

            let assistantMessageId: string | undefined;

            // The reply streams to this tab and is saved from it, so closing the tab loses it. The guard
            // belongs to this send, not to the component: it outlives an unmount (the chat route can
            // unmount while the request runs) and does not depend on another send's state.
            const releaseUnloadGuard = acquireUnloadGuard();
            // Each token rebuilds the chat's message list and re-renders its readers, so the reply is shown once a frame.
            const update = createLatestPerFrame(({ reasoning, text }: { reasoning: string; text: string }) =>
                setLive((current) => (current?.sendId === sendId ? { ...current, reasoning, text } : current)),
            );

            pendingUpdateRef.current?.cancel();
            pendingUpdateRef.current = update;

            try {
                // Asked at each send: the address saved with the endpoint may be another program's by now, and the chat's text goes there.
                const baseUrl = isNetworkServer(target.baseUrl) ? await liveBaseUrl(target.baseUrl) : target.baseUrl;

                if (baseUrl === undefined) {
                    update.cancel();
                    setLive(null);
                    onNotSaved(i18n._(describeLocalError({ kind: "app-needed" })));

                    return;
                }

                const result = await runLocalTurn({
                    ...(attachedText && { attachedText }),
                    baseUrl,
                    describeError: (info) => i18n._(describeLocalError(info)),
                    history,
                    images,
                    modelId: target.modelId,
                    onUpdate: (text, reasoning) => {
                        update.push({ reasoning, text });
                    },
                    onWait: (wait) => {
                        setLive((current) => (current?.sendId === sendId ? { ...current, wait } : current));
                    },
                    prompt,
                    save: async (input) => {
                        const saved = await saveLocalTurn({
                            ...input,
                            ...(branch && { branch: { kind: branch.kind, messageId: branch.messageId as Id<"messages"> } }),
                            ...draftFromField(draftFrom),
                            ...(fileIds && fileIds.length > 0 && { fileIds: fileIds as Id<"chatFiles">[] }),
                            ...(language && { language }),
                            model,
                            ...(!threadId && temporary),
                            ...(threadId && { threadId: threadId as Id<"threads"> }),
                        });

                        assistantMessageId = saved.assistantMessageId;

                        return saved;
                    },
                    signal: controller.signal,
                    systemPrompt,
                });

                if (!result.saved) {
                    update.cancel();
                    setLive(null);
                    onNotSaved(result.error.kind === "aborted" ? undefined : i18n._(describeLocalError(result.error)));

                    return;
                }

                // The saved reply is the full text: show the last tokens before it is marked saved.
                update.flush();
                setLive((current) => (current && assistantMessageId ? { ...current, persistedId: assistantMessageId } : null));
                onSaved({
                    isNewThread: !threadId,
                    // A reply guard stop is shown in the thread, on the reply itself: no banner for it too.
                    message: result.error && !isReplyStopKind(result.error.kind) ? i18n._(describeLocalError(result.error)) : undefined,
                    threadId: result.threadId,
                });
            } catch (error) {
                // The save itself failed (rate limit, validation, network to our backend).
                update.cancel();
                setLive(null);
                onNotSaved(error instanceof Error ? error.message : undefined);
            } finally {
                releaseUnloadGuard();

                if (abortRef.current === controller) {
                    abortRef.current = null;
                }

                if (pendingUpdateRef.current === update) {
                    pendingUpdateRef.current = null;
                }
            }
        },
        [i18n, model, saveLocalTurn, target],
    );

    const streamingMessage = useMemo((): UIMessage | null => {
        if (!live) {
            return null;
        }

        const id = `local-${live.startedAt}`;

        return {
            _creationTime: live.startedAt,
            id,
            key: id,
            model: target?.modelId,
            order: Number.MAX_SAFE_INTEGER,
            parts: [
                ...(live.reasoning ? [{ state: "streaming" as const, text: live.reasoning, type: "reasoning" as const }] : []),
                { text: live.text, type: "text" as const },
            ],
            role: "assistant",
            status: live.persistedId ? "success" : "streaming",
            stepOrder: 1,
            text: live.text,
        } as UIMessage;
    }, [live, target?.modelId]);

    const isStreaming = live !== null && !live.persistedId;

    return {
        cancel,
        isStreaming,
        send,
        streamingMessage,
        streamingThreadId: isStreaming ? live.threadId : undefined,
        target,
        wait: isStreaming ? live.wait : undefined,
    };
};

export default useLocalModelTurn;

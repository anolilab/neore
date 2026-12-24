"use client";

/**
 * useComparisonChat - Hook for managing multi-model comparison chat
 *
 * Handles:
 * - Creating comparison parent thread and child model threads
 * - Sending messages to multiple models in parallel
 * - Tracking streaming state for each model
 * - Managing thread relationships
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { withUnlockProofBody } from "@neore/client-runtime";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { supportsReasoningEffort } from "@/features/chat/model-settings/reasoning-effort-steps";
import { useGatewayModels } from "@/hooks/use-gateway-models";
import env from "@/lib/env";
import { NetworkError } from "@/lib/errors";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";

import type { ComparisonBranch } from "../../thread/comparison-view";
import type { GatewayErrorBody } from "../context/chat-gateway";
import { gatewayError } from "../context/chat-gateway";
import type { PendingAttachment } from "../stores/chat-ui-store";
import { useChatUIStore } from "../stores/chat-ui-store";
import type { ModelId } from "../stores/model-store";
import { useModelStore } from "../stores/model-store";
import type { DraftOrigin } from "../utils/draft-origin";
import { newChatTemporaryFields } from "../utils/new-chat-temporary";

/** Chat stream endpoint — all requests go through the LLM Gateway */
const CHAT_STREAM_URL = `${env.VITE_LLM_GATEWAY_URL}/v1/chat`;

// The bearer is read at send time (the client's, which is renewed), not the route-load prop.
const bearerHeader = (bearer: string | null | undefined): Record<string, string> => (bearer ? { Authorization: `Bearer ${bearer}` } : {});

/** What became of one child's copy of a follow-up: `error` is why the child does not have it, absent when it does. */
export interface ComparisonSendOutcome {
    error?: Error;
    model: string;
    threadId: string;
}

/** Posts one child's follow-up and answers with the refusal, if any. A request that got no answer counts as refused. */
const postFollowUp = async (body: Record<string, unknown> & { threadId: string }, authHeader: Record<string, string>): Promise<Error | undefined> => {
    try {
        const response = await fetch(CHAT_STREAM_URL, {
            // Each child is its own thread: a locked one takes its own proof (`packages/client-runtime/src/unlock-proofs.ts`).
            body: JSON.stringify(withUnlockProofBody(body, body.threadId)),
            headers: {
                "Content-Type": "application/json",
                ...authHeader,
            },
            method: "POST",
        });

        if (response.ok) {
            return undefined;
        }

        const errorBody = (await response.json().catch(() => {
            return {};
        })) as GatewayErrorBody;

        console.error(`[useComparisonChat] Failed to send to existing thread ${body.threadId}:`, errorBody);

        return gatewayError(response.status, errorBody);
    } catch (error) {
        console.error(`[useComparisonChat] Failed to send to existing thread ${body.threadId}:`, error);

        return new NetworkError();
    }
};

export interface ComparisonState {
    /** Child threads for each model */
    branches: ComparisonBranch[];
    /** Whether this is a comparison thread */
    isComparisonThread: boolean;
    /** Whether comparison is currently streaming */
    isStreaming: boolean;
    /** Parent comparison thread ID */
    parentThreadId: string | null;
}

interface UseComparisonChatOptions {
    jwtToken: string;
    /** Existing parent thread ID (if resuming a comparison) */
    parentThreadId?: string;
}

interface UseComparisonChatReturn {
    /** Whether comparison mode is enabled */
    comparisonMode: boolean;
    /** Loading state */
    isLoading: boolean;
    /** Selected models for comparison */
    selectedModels: ModelId[];
    /** Send a message to all selected models (creates new child threads) */
    sendComparisonMessage: (text: string, models: ModelId[], attachments?: PendingAttachment[], draftFrom?: DraftOrigin) => Promise<void>;
    /** Send a follow-up message to existing child threads (no thread creation). Never rejects for a child's refusal. */
    sendToExistingChildren: (
        text: string,
        children: { model: string; threadId: string }[],
        attachments?: PendingAttachment[],
        draftFrom?: DraftOrigin,
    ) => Promise<ComparisonSendOutcome[]>;
    /** Current comparison state */
    state: ComparisonState;
}

const useComparisonChat = ({ jwtToken, parentThreadId }: UseComparisonChatOptions): UseComparisonChatReturn => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const lunora = useLunora();
    const navigate = useNavigate();

    // Model store state
    const comparisonMode = useModelStore((state) => state.comparisonMode);
    const selectedModels = useModelStore((state) => state.selectedModelsForComparison);
    const getPendingSettings = useModelStore((state) => state.getPendingSettings);
    const { data: userSettings } = useUserSettings();
    const gatewayModels = useGatewayModels();
    // The pending effort skips a child whose model is known not to reason: it would be stored on the thread and ignored.
    const effortFor = useCallback(
        (model: string, effort: number | undefined) =>
            gatewayModels.some((candidate) => candidate.id === model) && !supportsReasoningEffort(gatewayModels, model) ? undefined : effort,
        [gatewayModels],
    );
    const newChatsTemporary = userSettings?.newChatsTemporary === true;

    // clearComposer is only called inside an async callback, not in render output,
    // so access it via getState() to avoid an unnecessary store subscription.

    // Local state
    const [isLoading, setIsLoading] = useState(false);
    const [parentThread, setParentThread] = useState<string | null>(parentThreadId ?? null);
    const [branches, setBranches] = useState<ComparisonBranch[]>([]);

    // Mutations
    const { mutateAsync: createThreadMutation } = useMutation(crpc.chat.functions.createThread.mutationOptions());
    const { mutateAsync: createRelationshipMutation } = useMutation(crpc.chat.functions.createThreadRelationshipPublic.mutationOptions());

    // Check if any branch is streaming
    const isStreaming = useMemo(() => branches.some((b) => b.isLoading || !!b.activeStreamId), [branches]);

    // Cheap boolean derived from two primitives — no useMemo overhead needed (rerender-simple-expression-in-memo).
    const isComparisonThread = !!parentThread && branches.length > 0;

    /**
     * Send a message to multiple models in parallel
     */
    const sendComparisonMessage = useCallback(
        async (text: string, models: ModelId[], attachments?: PendingAttachment[], draftFrom?: DraftOrigin) => {
            if (models.length < 2) {
                console.error("[useComparisonChat] Not enough models selected");

                return;
            }

            setIsLoading(true);

            const comparisonTitle = t`Model Comparison`;

            try {
                const pendingSettings = getPendingSettings();
                const authHeader = bearerHeader(lunora.getAuthToken() ?? jwtToken);
                // Only a comparison this send starts is a new chat; its parent and children share the choice.
                // Children added to an existing comparison stay permanent, so the parent never lists an expired child.
                const temporaryFields = parentThread ? undefined : newChatTemporaryFields(pendingSettings, newChatsTemporary);

                // Create parent comparison thread if it doesn't exist
                let comparisonParentId = parentThread;

                if (!comparisonParentId) {
                    comparisonParentId = await createThreadMutation({
                        branchName: comparisonTitle,
                        customSystemPrompt: pendingSettings?.customSystemPrompt,
                        language: pendingSettings?.language,
                        model: models[0] ?? "unknown",
                        multiChat: true, // Flag for instant detection without querying children
                        // The comparison view's effort shortcuts start from the parent's effort, so it carries what the children got.
                        reasoningEffort: models.some((model) => effortFor(model, pendingSettings?.reasoningEffort) !== undefined)
                            ? pendingSettings?.reasoningEffort
                            : undefined,
                        ...temporaryFields,
                    });
                    setParentThread(comparisonParentId);
                }

                // Prepare file IDs from attachments
                const fileIds = attachments?.flatMap((a) => (a.status === "complete" && typeof a.fileId === "string" && a.fileId.length > 0 ? [a.fileId] : []));

                // Create child threads and send messages in parallel
                const branchPromises = models.map(async (model): Promise<ComparisonBranch> => {
                    const reasoningEffort = effortFor(model, pendingSettings?.reasoningEffort);
                    // Create child thread for this model
                    const childThreadId = await createThreadMutation({
                        branchName: model,
                        customSystemPrompt: pendingSettings?.customSystemPrompt,
                        enabledFeatures: pendingSettings?.enabledFeatures,
                        language: pendingSettings?.language,
                        model,
                        reasoningEffort,
                        statelessMode: pendingSettings?.statelessMode,
                        ...temporaryFields,
                    });

                    // The link comes first: a comparison column takes its parent's permission mode through it, and the run reads
                    // the mode when it starts.
                    await createRelationshipMutation({
                        branchPoint: 0,
                        branchType: "comparison",
                        // Both ids are widened to `string` here: the parent may come
                        // from the `parentThreadId` prop and `createThreadMutation`
                        // returns the new thread's id, so re-apply the brand.
                        parentThreadId: comparisonParentId! as Id<"threads">,
                        threadId: childThreadId as Id<"threads">,
                    });

                    const response = await fetch(CHAT_STREAM_URL, {
                        body: JSON.stringify({
                            customSystemPrompt: pendingSettings?.customSystemPrompt,
                            enabledFeatures: pendingSettings?.enabledFeatures,
                            fileIds,
                            language: pendingSettings?.language,
                            model,
                            prompt: text,
                            ...(draftFrom !== undefined && { draftFrom }),
                            reasoningEffort,
                            statelessMode: pendingSettings?.statelessMode,
                            threadId: childThreadId,
                        }),
                        headers: {
                            "Content-Type": "application/json",
                            ...authHeader,
                        },
                        method: "POST",
                    });

                    if (!response.ok) {
                        const errorData = await response.json().catch(() => {
                            return {};
                        });

                        console.error(`[useComparisonChat] Failed to send to ${model}:`, errorData);

                        return {
                            activeStreamId: null,
                            isLoading: false,
                            messages: [],
                            model,
                            threadId: childThreadId,
                        };
                    }

                    const data = (await response.json().catch(() => {
                        return {};
                    })) as Record<string, unknown>;

                    return {
                        activeStreamId: (data.streamId as string) || null,
                        isLoading: true,
                        messages: [],
                        model,
                        threadId: childThreadId,
                    };
                });

                // Wait for all branches to be created and messages sent
                const newBranches = await Promise.all(branchPromises);

                setBranches(newBranches);

                // Navigate to comparison view (parent thread)
                void navigate({
                    params: { threadId: comparisonParentId },
                    to: "/chat/$threadId",
                });

                useChatUIStore.getState().clearComposer();
            } catch (error) {
                console.error("[useComparisonChat] Error sending comparison message:", error);
            } finally {
                setIsLoading(false);
            }
        },
        [parentThread, jwtToken, lunora, getPendingSettings, newChatsTemporary, createThreadMutation, createRelationshipMutation, navigate, t, effortFor],
    );

    /**
     * Send a follow-up message to existing child threads (no thread creation, no navigation)
     */
    const sendToExistingChildren = useCallback(
        async (text: string, children: { model: string; threadId: string }[], attachments?: PendingAttachment[], draftFrom?: DraftOrigin) => {
            if (children.length === 0) {
                return [];
            }

            setIsLoading(true);

            try {
                const pendingSettings = getPendingSettings();
                const authHeader = bearerHeader(lunora.getAuthToken() ?? jwtToken);

                const fileIds = attachments?.flatMap((a) => (a.status === "complete" && typeof a.fileId === "string" && a.fileId.length > 0 ? [a.fileId] : []));

                const outcomes = await Promise.all(
                    children.map(async ({ model, threadId: childThreadId }): Promise<ComparisonSendOutcome> => {
                        const error = await postFollowUp(
                            {
                                customSystemPrompt: pendingSettings?.customSystemPrompt,
                                enabledFeatures: pendingSettings?.enabledFeatures,
                                fileIds,
                                language: pendingSettings?.language,
                                model,
                                prompt: text,
                                ...(draftFrom !== undefined && { draftFrom }),
                                reasoningEffort: effortFor(model, pendingSettings?.reasoningEffort),
                                statelessMode: pendingSettings?.statelessMode,
                                threadId: childThreadId,
                            },
                            authHeader,
                        );

                        return { error, model, threadId: childThreadId };
                    }),
                );

                return outcomes;
            } finally {
                setIsLoading(false);
            }
        },
        [jwtToken, lunora, getPendingSettings, effortFor],
    );

    // isComparisonThread is a derived const from parentThread + branches, so no extra dep needed.
    const state: ComparisonState = useMemo(() => {
        return {
            branches,
            isComparisonThread,
            isStreaming,
            parentThreadId: parentThread,
        };
    }, [parentThread, branches, isStreaming]);

    return {
        comparisonMode,
        isLoading,
        selectedModels,
        sendComparisonMessage,
        sendToExistingChildren,
        state,
    };
};

export default useComparisonChat;

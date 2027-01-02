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

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { supportsReasoningEffort } from "@/features/chat/model-settings/reasoning-effort-steps";
import { useGatewayModels } from "@/hooks/use-gateway-models";
import env from "@/lib/env";
import { ErrorUtilities, NetworkError } from "@/lib/errors";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { draftGeneration } from "../../split/composer-drafts";
import { appendToComposerFor } from "../../split/pane-state";
import type { ComparisonBranch } from "../../thread/comparison-view";
import { toAppError } from "../context/chat-action-shared";
import type { GatewayErrorBody } from "../context/chat-gateway";
import { gatewayError } from "../context/chat-gateway";
import type { PendingAttachment } from "../stores/chat-ui-store";
import { useChatUIStore } from "../stores/chat-ui-store";
import type { ModelId } from "../stores/model-store";
import { useModelStore } from "../stores/model-store";
import type { DraftOrigin } from "../utils/draft-origin";
import { newChatTemporaryFields } from "../utils/new-chat-temporary";
import { pageContextOf } from "../utils/page-note";
import { withPages } from "../utils/pull-request-page";
import { voiceTranscriptOf } from "../utils/voice-note";
import useComparisonRefusalMessage from "./use-comparison-refusal-message";

/** Chat stream endpoint — all requests go through the LLM Gateway */
const CHAT_STREAM_URL = `${env.VITE_LLM_GATEWAY_URL}/v1/chat`;

// The bearer is read at send time (the client's, which is renewed), not the route-load prop.
const bearerHeader = (bearer: string | null | undefined): Record<string, string> => (bearer ? { Authorization: `Bearer ${bearer}` } : {});

/** What became of one child's copy of a message: `error` is why the child does not have it, absent when it does. */
export interface ComparisonSendOutcome {
    error?: Error;
    model: string;
    threadId: string;
}

/** Posts one child's prompt (a first send or a follow-up) and answers with the refusal, if any. A request that got no answer counts as refused. */
const postPrompt = async (
    body: Record<string, unknown> & { threadId: string },
    authHeader: Record<string, string>,
): Promise<{ error?: Error; streamId?: string }> => {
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
            const data = (await response.json().catch(() => {
                return {};
            })) as { streamId?: string };

            return { streamId: data.streamId };
        }

        const errorBody = (await response.json().catch(() => {
            return {};
        })) as GatewayErrorBody;

        console.error(`[useComparisonChat] Failed to send to thread ${body.threadId}:`, errorBody);

        return { error: gatewayError(response.status, errorBody) };
    } catch (error) {
        console.error(`[useComparisonChat] Failed to send to thread ${body.threadId}:`, error);

        return { error: new NetworkError() };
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
    const { i18n, t } = useLingui();
    const refusalMessageOf = useComparisonRefusalMessage();
    const { data: sessionData } = useAuthSession();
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
    const { mutateAsync: deleteThreadMutation } = useMutation(crpc.chat.functions.softDeleteThread.mutationOptions());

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
            // Read before any request: a draft must never land in the storage of an account that signed in or out meanwhile.
            const userId = sessionData?.user?.id;
            const generation = draftGeneration(userId);
            let createdParent: string | undefined;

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
                    createdParent = comparisonParentId;
                    setParentThread(comparisonParentId);
                }

                // Prepare file IDs from attachments
                const fileIds = attachments?.flatMap((a) => (a.status === "complete" && typeof a.fileId === "string" && a.fileId.length > 0 ? [a.fileId] : []));
                const voiceTranscript = voiceTranscriptOf(attachments);
                const notesPage = pageContextOf(attachments);

                // Create child threads and send messages in parallel
                const branchPromises = models.map(async (model): Promise<{ branch: ComparisonBranch; created: boolean; outcome: ComparisonSendOutcome }> => {
                    let childThreadId = "";
                    const reasoningEffort = effortFor(model, pendingSettings?.reasoningEffort);

                    try {
                        // Create child thread for this model
                        childThreadId = await createThreadMutation({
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

                        const body = {
                            customSystemPrompt: pendingSettings?.customSystemPrompt,
                            enabledFeatures: pendingSettings?.enabledFeatures,
                            fileIds,
                            language: pendingSettings?.language,
                            model,
                            ...withPages(text, undefined, notesPage),
                            ...(draftFrom !== undefined && { draftFrom }),
                            voiceTranscript,
                            reasoningEffort,
                            statelessMode: pendingSettings?.statelessMode,
                            threadId: childThreadId,
                        };
                        const { error, streamId } = await postPrompt(body, authHeader);

                        return {
                            created: true,
                            branch: { activeStreamId: streamId || null, isLoading: error === undefined, messages: [], model, threadId: childThreadId },
                            outcome: { error, model, threadId: childThreadId },
                        };
                    } catch (error) {
                        // This column never got its thread or link: the others are still sent, and this one is named as not sent.
                        return {
                            branch: { activeStreamId: null, isLoading: false, messages: [], model, threadId: childThreadId },
                            created: false,
                            outcome: { error: error instanceof Error ? error : new Error(String(error)), model, threadId: childThreadId },
                        };
                    }
                });

                // Wait for all branches to be created and messages sent
                const results = await Promise.all(branchPromises);

                // A column whose link failed keeps its thread: the link may have been saved even though its answer was lost, and a
                // trashed column would still be listed under the parent (`readChildThreads` keeps trashed children).

                // Nothing was created for any column: nothing exists to go to, and the draft stays where it is. The parent this
                // send made is moved to the trash (best effort), so retries do not pile up empty comparisons; a parent that was
                // there before (the prop) is never touched.
                if (results.every(({ created }) => !created)) {
                    if (createdParent !== undefined) {
                        setParentThread(null);
                        void deleteThreadMutation({ threadId: createdParent as Id<"threads"> }).catch((deleteError: unknown) => {
                            console.error("[useComparisonChat] Could not remove the empty comparison:", deleteError);
                        });
                    }

                    throw results[0]?.outcome.error ?? new Error("No comparison column was created");
                }

                setBranches(results.map(({ branch }) => branch));

                const refusal = refusalMessageOf(
                    results.map(({ created, outcome }) => {
                        return { ...outcome, notAdded: !created };
                    }),
                );
                // Only a column that joined the comparison can be sent to again from the parent: its composer posts to the linked
                // children. A column that was never created gets no hand-over, or a resend would repeat the message for the others.
                const handOver = results.some(({ created, outcome }) => created && outcome.error !== undefined);

                // The composer is emptied first, then the draft is handed to the parent's composer in the same step as the route
                // change, never after it: the navigation can wait (a pending app update holds it) or never settle.
                useChatUIStore.getState().clearComposer();

                if (refusal !== undefined) {
                    showError(refusal, { duration: 10_000, id: "comparison-send-refused" });
                }

                if (handOver) {
                    // Sending from the parent repeats it through the follow-up path. Parked or stored now, it is restored when that
                    // composer mounts (`composer.tsx`, `chat-split-view.tsx`).
                    // Without a session (and a navigation that never happens) it is only parked in memory, and a reload loses it.
                    appendToComposerFor(
                        comparisonParentId,
                        { attachments: attachments ?? [], draftFrom, text },
                        // Nothing lands in the composer of an account that changed meanwhile.
                        { isStillWanted: () => generation === draftGeneration(userId), userId },
                    );
                }

                // Navigate to comparison view (parent thread). The threads exist whatever the children said.
                void navigate({
                    params: { threadId: comparisonParentId },
                    to: "/chat/$threadId",
                });
            } catch (error) {
                console.error("[useComparisonChat] Error sending comparison message:", error);
                // The draft stays in the composer: nothing exists to send it again from.
                showError(ErrorUtilities.getUserMessage(toAppError(error), i18n), { id: "comparison-send-refused" });
            } finally {
                setIsLoading(false);
            }
        },
        [
            parentThread,
            jwtToken,
            lunora,
            getPendingSettings,
            newChatsTemporary,
            createThreadMutation,
            createRelationshipMutation,
            deleteThreadMutation,
            navigate,
            t,
            effortFor,
            i18n,
            refusalMessageOf,
            sessionData?.user?.id,
        ],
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
                const voiceTranscript = voiceTranscriptOf(attachments);
                const notesPage = pageContextOf(attachments);

                const outcomes = await Promise.all(
                    children.map(async ({ model, threadId: childThreadId }): Promise<ComparisonSendOutcome> => {
                        const { error } = await postPrompt(
                            {
                                customSystemPrompt: pendingSettings?.customSystemPrompt,
                                enabledFeatures: pendingSettings?.enabledFeatures,
                                fileIds,
                                language: pendingSettings?.language,
                                model,
                                ...withPages(text, undefined, notesPage),
                                ...(draftFrom !== undefined && { draftFrom }),
                                voiceTranscript,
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

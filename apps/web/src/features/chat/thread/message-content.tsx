"use client";

/**
 * MessageContent - Web app container.
 * Lifts MCP tool metadata and wires artifact components into the shared chat-ui renderer.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { FileActionContext } from "@neore/chat-ui/chat/file-action-context";
import MessageContentUI from "@neore/chat-ui/chat/message-content";
import { ToolOutputLoaderProvider } from "@neore/chat-ui/chat/tool-output-loader";
import type { ChatMessage, SandboxOutputs, ToolOutputRef, ToolPart } from "@neore/chat-ui/types";
import { resolveMcpToolName } from "@neore/chat-ui/utils/mcp-tool-name";
import { withUnlockProof } from "@neore/client-runtime";
import { FetchableOriginsProvider } from "@neore/ui/components/file-renderers/fetchable-origins-provider";
import { originsOf } from "@neore/ui/hooks/use-fetchable-origins";
import { useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { lazy, memo, Suspense, useCallback, useMemo } from "react";

import { useCopyFileAction } from "@/features/chat/copy-file/copy-file-action";
import useMCPToolMeta from "@/features/chat/core/hooks/use-mcp-tool-meta";
import LinkPreviewSlot from "@/features/chat/link-preview/link-preview-slot";
import PinnableImage from "@/features/chat/pins/pinnable-image";
import HostSteerDivider from "@/features/chat/thread/host-steer-divider";
import { piecesOf } from "@/features/chat/thread/host-steer-pieces";
import ReplyFiles from "@/features/chat/thread/reply-files";
import ToolAutoApproval from "@/features/chat/thread/tool-auto-approval";
import TOOL_WIDGETS from "@/features/chat/thread/widgets";
import KnowledgeSourceGroup from "@/features/knowledge/components/knowledge-source-group";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";

/**
 * The origins a file preview may fetch besides the app's own: the backend's,
 * which serves signed storage URLs. Read raw, like `link-preview-slot`, because
 * `@/lib/env` validation would make every importer of the chat row fail to load in tests.
 */
const FETCHABLE_ORIGINS = originsOf(import.meta.env.VITE_LUNORA_URL as string | undefined);

const LazyDocumentArtifact = lazy(() => import("@/features/canvas/document-artifact"));
const LazyMcpAppView = lazy(() => import("@/features/chat/thread/mcp-app-view"));
const LazyToolApproval = lazy(() => import("@/features/chat/thread/tool-approval"));
const LazyAskUserPrompt = lazy(() => import("@/features/chat/thread/ask-user-prompt"));
const LazyRequestSecretPrompt = lazy(() => import("@/features/chat/thread/request-secret-prompt"));
const LazySentSecretCard = lazy(() => import("@/features/chat/thread/sent-secret-card"));
const LazySubAgentToolView = lazy(() => import("@/features/sub-agents/components/sub-agent-tool-view"));
const LazySandboxFiles = lazy(() => import("@/features/chat/thread/sandbox-files"));
const LazyCodingAgentToolView = lazy(() => import("@/features/coding-agents/components/coding-agent-tool-view"));
const LazyDeviceToolCall = lazy(() => import("@/features/devices/components/device-tool-call"));
const LazyBrowserHumanCheck = lazy(() => import("@/features/chat/browser-live-view/browser-human-check"));
const LazyPresentationArtifact = lazy(() =>
    import("@/features/slides").then((m) => {
        return { default: m.PresentationArtifact };
    }),
);

// Suspense-wrapped adapters so chat-ui's MessageContent doesn't need to know about lazy loading
const DocumentArtifact: FC<{ documentId: string; kind: string; threadId?: string; title: string; version: number }> = ({ kind, ...props }) => (
    <Suspense fallback={null}>
        <LazyDocumentArtifact kind={kind as "code" | "design" | "image" | "sheet" | "text"} {...props} />
    </Suspense>
);

const McpApp: FC<{ part: any; resourceUri: string; serverName: string; toolName: string }> = (props) => (
    <Suspense fallback={null}>
        <LazyMcpAppView {...props} />
    </Suspense>
);

const AskUserPrompt: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazyAskUserPrompt {...props} />
    </Suspense>
);

const RequestSecretPrompt: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazyRequestSecretPrompt {...props} />
    </Suspense>
);

const SentSecretCard: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazySentSecretCard {...props} />
    </Suspense>
);

// An `askUser` or `requestSecret` call pauses as an approval request too, but is answered, not approved.
const ToolApproval: FC<{ part: ToolPart }> = ({ part }) => {
    if (part.type === "tool-askUser") {
        return <AskUserPrompt part={part} />;
    }

    if (part.type === "tool-requestSecret") {
        return <RequestSecretPrompt part={part} />;
    }

    return (
        <Suspense fallback={null}>
            <LazyToolApproval part={part} />
        </Suspense>
    );
};

const PresentationArtifact: FC<{ presentationId: string; slideCount: number; styleName?: string; title: string }> = (props) => (
    <Suspense fallback={null}>
        <LazyPresentationArtifact {...props} />
    </Suspense>
);

const CodingAgentToolView: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazyCodingAgentToolView {...props} />
    </Suspense>
);

// A tool that runs on the user's own computer: its status comes from the device, live.
const DeviceToolCall: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazyDeviceToolCall {...props} />
    </Suspense>
);

// The agent's browser reached a page only a person can clear: the "Needs you" card, with its live browser status.
const BrowserHumanCheck: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazyBrowserHumanCheck {...props} />
    </Suspense>
);

const SandboxFiles: FC<SandboxOutputs> = (props) => (
    <Suspense fallback={null}>
        <LazySandboxFiles {...props} />
    </Suspense>
);

const SubAgentToolView: FC<{ part: ToolPart }> = (props) => (
    <Suspense fallback={null}>
        <LazySubAgentToolView {...props} />
    </Suspense>
);

/** Tools whose view follows state that lives outside the message (a background run), or needs the user. */
const TOOL_VIEWS: Record<string, FC<{ part: ToolPart }>> = {
    askUser: AskUserPrompt,
    delegateToCodingAgent: CodingAgentToolView,
    delegateToSubAgent: SubAgentToolView,
    messageWorker: SubAgentToolView,
    requestSecret: RequestSecretPrompt,
    sendSecret: SentSecretCard,
};

interface MessageContentProps {
    className?: string;
    isStreaming?: boolean;
    message: UIMessage;

    /**
     * Whether an image of the reply can be pinned (default: yes). Off where a pin would not land in this chat's pins: a
     * reply still streaming has no saved id yet, and a comparison column is another thread.
     */
    pinImages?: boolean;
}

// Memoized, with a `components` object that only changes with the MCP tool
// metadata: chat-ui's MessageContent is memoized too, and a fresh object per
// render would re-render every message's content for nothing.
const MessageContent: FC<MessageContentProps> = memo(({ className, isStreaming, message, pinImages = true }) => {
    const { t } = useLingui();
    const toolMeta = useMCPToolMeta(message.parts.some((part: UIMessage["parts"][number]) => resolveMcpToolName(part) !== null));
    // Stable per locale, so the memoized chat-ui renderer is not re-rendered for it.
    const citationLabel = useCallback((index: number) => t`Source ${index}`, [t]);
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const copyFileAction = useCopyFileAction();
    // A tool output the thread page left out, fetched on expand through the same access gate as the page.
    const loadToolOutput = useCallback(
        async (ref: ToolOutputRef) => {
            const args = withUnlockProof({
                messageId: ref.messageId as Id<"messages">,
                threadId: ref.threadId as Id<"threads">,
                toolCallId: ref.toolCallId,
            });
            // The output can hold signed links, which stay valid at least 12 hours (`backend/lunora/lib/storage-ref.ts`); refetch within the hour.
            const { output } = await queryClient.fetchQuery({
                ...crpc.chat.functions.getToolOutput.queryOptions(args, { live: false }),
                staleTime: 60 * 60 * 1000,
            });

            return output;
        },
        [crpc, queryClient],
    );
    const pieces = useMemo(() => piecesOf(message), [message]);
    const components = useMemo(() => {
        return {
            BrowserHumanCheck,
            DeviceToolCall,
            DocumentArtifact,
            ...(pinImages && { Image: PinnableImage }),
            McpApp,
            PresentationArtifact,
            SandboxFiles,
            SourceGroup: KnowledgeSourceGroup,
            ToolApproval,
            ToolAutoApproval,
            toolMeta,
            toolViews: TOOL_VIEWS,
            toolWidgets: TOOL_WIDGETS,
        };
    }, [pinImages, toolMeta]);

    return (
        <FetchableOriginsProvider origins={FETCHABLE_ORIGINS}>
            <ToolOutputLoaderProvider value={loadToolOutput}>
                <ReplyFiles message={message}>
                    <FileActionContext value={copyFileAction}>
                        {pieces === undefined ? (
                            <MessageContentUI
                                citationLabel={citationLabel}
                                className={className}
                                components={components}
                                isStreaming={isStreaming}
                                message={message as unknown as ChatMessage}
                            />
                        ) : (
                            pieces.map((piece, index) =>
                                piece.kind === "steer" ? (
                                    // eslint-disable-next-line react/no-array-index-key -- the pieces of one reply are positions, never reordered
                                    <HostSteerDivider key={`steer-${String(index)}`} words={piece.words} />
                                ) : (
                                    <MessageContentUI
                                        citationLabel={citationLabel}
                                        className={className}
                                        components={components}
                                        // eslint-disable-next-line react/no-array-index-key -- the pieces of one reply are positions, never reordered
                                        key={`message-${String(index)}`}
                                        // Only the last piece can still be written to.
                                        isStreaming={isStreaming === true && index === pieces.length - 1}
                                        message={piece.message as unknown as ChatMessage}
                                    />
                                ),
                            )
                        )}
                    </FileActionContext>
                </ReplyFiles>
                <LinkPreviewSlot isStreaming={isStreaming} message={message} />
            </ToolOutputLoaderProvider>
        </FetchableOriginsProvider>
    );
});

MessageContent.displayName = "MessageContent";
export default MessageContent;

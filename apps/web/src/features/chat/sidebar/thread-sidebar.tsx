"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Label } from "@neore/ui/components/label";
import { Sidebar, SidebarContent, SidebarRail } from "@neore/ui/components/sidebar";
import { Switch } from "@neore/ui/components/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import { Textarea } from "@neore/ui/components/textarea";
import { useMutation } from "@tanstack/react-query";
import { Braces, FileText, FolderTree, Loader2, MessageCircleQuestionIcon, MessageSquare, PinIcon, Sparkles } from "lucide-react";
import type { FC, MouseEvent as ReactMouseEvent } from "react";
import { Activity, lazy, Suspense, useEffect, useRef, useState } from "react";

import AsidePanel from "@/features/chat/aside/aside-panel";
import { ASIDE_TAB } from "@/features/chat/aside/open-aside";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { FILES_TAB } from "@/features/chat/files/files-tab-id";
import { useFilesTabShown } from "@/features/chat/files/use-files-tab-shown";
import useModelCombobox from "@/features/chat/model-settings/use-model-combobox";
import PinsSidebarTab from "@/features/chat/pins/pins-sidebar-tab";
import ApplyPresetMenu from "@/features/chat/prompt-improvement/components/apply-preset-menu";
import SystemPromptOptimizerDialog from "@/features/chat/prompt-improvement/components/system-prompt-optimizer-dialog";
import { RIGHT_SIDEBAR_MAX_WIDTH, RIGHT_SIDEBAR_MIN_WIDTH, useUIStateStore } from "@/features/layout/stores/ui-state-store";
import PromptsSidebarTab from "@/features/prompts/components/prompts-sidebar-tab";
import ThreadVariablesConfig from "@/features/prompts/components/thread-variables-config";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useCRPC } from "@/lib/lunora/crpc";

import type { ThreadContextRecord } from "./thread-context";
import ThreadContext from "./thread-context";
import { effectiveRightSidebarTab, isTextModelId } from "./use-thread-context-shown";

// The Files tab reads the person's computer, in the desktop app only: its code stays out of the first load.
const FilesTab = lazy(() => import("@/features/chat/files/files-tab"));

interface ThreadSidebarProps {
    threadId?: string;
}

const ThreadSummary: FC<{ threadId?: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { thread, updateThread } = useModelCombobox({ threadId });
    const pendingSettings = useModelStore((state) => state.pendingSettings);
    const flaggedModels = useFeatureFlaggedModels();
    const modelsMap = new Map(flaggedModels.map((m) => [m.id, m]));

    // Mutation to generate summary
    const { isPending: isGeneratingSummary, mutate: generateSummary } = useMutation({
        ...crpc.chat.functions.generateSummary.mutationOptions(),
    });

    // Check if the thread model is a text model (summary only works for text models)
    const threadModelDefinition = thread?.model ? modelsMap.get(thread.model) : undefined;
    const isTextModel = !thread?.model || (threadModelDefinition?.mode || "text") === "text";

    const threadStatelessMode = (thread as { statelessMode?: boolean } | undefined)?.statelessMode;
    const threadCustomSystemPrompt = (thread as { customSystemPrompt?: string } | undefined)?.customSystemPrompt;

    const isNewThread = !threadId || threadId === "default" || !thread;

    const effectiveStatelessMode = isNewThread ? pendingSettings?.statelessMode : threadStatelessMode;
    const effectiveCustomSystemPrompt = isNewThread ? pendingSettings?.customSystemPrompt : threadCustomSystemPrompt;

    const [statelessMode, setStatelessMode] = useState<boolean>(effectiveStatelessMode ?? false);
    const [customSystemPrompt, setCustomSystemPrompt] = useState<string>(effectiveCustomSystemPrompt ?? "");
    const [isOptimizerOpen, setIsOptimizerOpen] = useState(false);

    // Reseed the local copies when the thread changes. Adjusted during render
    // rather than in an effect, so the sidebar never paints the previous thread's
    // system prompt.
    const [syncedThreadId, setSyncedThreadId] = useState(threadId);

    if (threadId !== syncedThreadId) {
        setSyncedThreadId(threadId);
        setStatelessMode(effectiveStatelessMode ?? false);
        setCustomSystemPrompt(effectiveCustomSystemPrompt ?? "");
    }

    const handleStatelessModeChange = async (enabled: boolean) => {
        try {
            setStatelessMode(enabled);

            await updateThread({
                statelessMode: enabled,
            });
        } catch (error) {
            console.error("[ThreadSidebar] Failed to update stateless mode:", error);
            setStatelessMode(!enabled);
        }
    };

    const promptTimeoutRef = useRef<NodeJS.Timeout | null>(null);

    const handleCustomSystemPromptChange = (value: string) => {
        setCustomSystemPrompt(value);

        if (promptTimeoutRef.current) {
            clearTimeout(promptTimeoutRef.current);
        }

        promptTimeoutRef.current = setTimeout(() => {
            updateThread({ customSystemPrompt: value || undefined });
            promptTimeoutRef.current = null;
        }, 500);
    };

    const handleOptimizedSystemPrompt = async (optimized: string) => {
        const trimmed = optimized.trim();

        await updateThread({ customSystemPrompt: trimmed || undefined });
        setCustomSystemPrompt(trimmed);
    };

    useEffect(
        () => () => {
            if (promptTimeoutRef.current) {
                clearTimeout(promptTimeoutRef.current);
            }
        },
        [],
    );

    // The server row can change under the same threadId (a new chat's first message creates it).
    // Skip while an edit is still waiting to be saved, or the echo would overwrite it.
    useEffect(() => {
        if (promptTimeoutRef.current) {
            return;
        }

        setStatelessMode(effectiveStatelessMode ?? false);
        setCustomSystemPrompt(effectiveCustomSystemPrompt ?? "");
    }, [effectiveStatelessMode, effectiveCustomSystemPrompt]);

    const handleGenerateSummary = () => {
        if (threadId && isTextModel) {
            // `threadId` is the `/chat/$threadId` route param, passed down as a plain string.
            generateSummary({ threadId: threadId as Id<"threads"> });
        }
    };

    const generateButton = threadId && isTextModel && (
        <Button className="h-7 gap-1.5 px-2 text-xs" disabled={isGeneratingSummary} onClick={handleGenerateSummary} size="sm" variant="ghost">
            {isGeneratingSummary ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
            {isGeneratingSummary ? t`Generating...` : t`Generate`}
        </Button>
    );

    return (
        <div className="space-y-5 py-4 pr-2 pl-1">
            {!isNewThread && threadId && <ThreadContext thread={thread as ThreadContextRecord} threadId={threadId} />}

            {thread?.summary && isTextModel ? (
                <div className="space-y-3">
                    <div className="flex items-center justify-between">
                        <h2 className="text-foreground text-[15px] font-semibold">{t`Thread summary`}</h2>
                        {generateButton}
                    </div>
                    <div className="text-muted-foreground surface-well rounded-[10px] px-3 py-2.5 text-[12.5px] leading-relaxed">
                        <p className="whitespace-pre-line">{thread.summary}</p>
                    </div>
                </div>
            ) : (
                // Nothing to read yet: one row with its action, not a box of instructions.
                <div className="surface-flat flex min-h-9 flex-wrap items-center justify-between gap-x-2 rounded-xl py-1 pr-1.5 pl-3">
                    <h2 className="text-foreground text-sm font-medium">{t`Thread summary`}</h2>
                    {isTextModel ? (
                        generateButton
                    ) : (
                        <p className="text-muted-foreground min-w-0 text-xs italic">{t`Summary is only available for text models.`}</p>
                    )}
                </div>
            )}

            <section aria-labelledby="thread-settings-heading" className="space-y-3">
                <h2 className="text-foreground text-[15px] font-semibold" id="thread-settings-heading">
                    {t`Thread settings`}
                </h2>
                <div className="divide-border/50 border-border/50 divide-y rounded-xl border *:p-3">
                    <div className="flex items-center justify-between gap-3">
                        <div className="flex flex-col gap-1">
                            <Label className="text-foreground text-sm font-medium">{t`Stateless Mode`}</Label>
                            <p className="text-muted-foreground text-xs">
                                {t`Process each message independently with only the system prompt and current input. No chat history context.`}
                            </p>
                        </div>
                        <Switch aria-label={t`Stateless Mode`} checked={statelessMode} onCheckedChange={handleStatelessModeChange} />
                    </div>

                    <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <Label className="text-foreground text-sm font-medium" htmlFor="custom-system-prompt">
                                {t`Custom System Prompt`}
                            </Label>
                            <div className="flex items-center gap-2">
                                <ApplyPresetMenu modelId={thread?.model} onApply={handleOptimizedSystemPrompt} />
                                <Button onClick={() => setIsOptimizerOpen(true)} size="sm" type="button" variant="outline">
                                    <Sparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                                    {t`Optimize`}
                                </Button>
                            </div>
                        </div>
                        <Textarea
                            className="bg-surface-well dark:bg-surface-well rounded-[10px] border-transparent [box-shadow:var(--surface-well-shadow)]"
                            expandable
                            expandableDialogTitle={t`Custom System Prompt`}
                            id="custom-system-prompt"
                            onBlur={(e) => {
                                if (promptTimeoutRef.current) {
                                    clearTimeout(promptTimeoutRef.current);
                                    promptTimeoutRef.current = null;
                                }

                                updateThread({ customSystemPrompt: e.target.value || undefined });
                            }}
                            onChange={(e) => {
                                handleCustomSystemPromptChange(e.target.value);
                            }}
                            placeholder={t`Enter your custom system prompt here. This will be used for every message.`}
                            value={customSystemPrompt}
                        />
                        <p className="text-muted-foreground text-xs">
                            {statelessMode
                                ? t`This prompt will be used for every message. Each message is processed independently without chat history.`
                                : t`This prompt will be used for every message alongside the conversation history.`}
                        </p>
                    </div>
                </div>
            </section>
            <SystemPromptOptimizerDialog
                initialPrompt={customSystemPrompt}
                modelId={thread?.model}
                onApply={handleOptimizedSystemPrompt}
                onOpenChange={setIsOptimizerOpen}
                open={isOptimizerOpen}
                threadId={threadId}
                title={t`Optimize thread system prompt`}
            />
        </div>
    );
};

// Minimum center content width to always keep visible
const MIN_CENTER_WIDTH = 320;
// Left sidebar width from route.tsx: calc(var(--spacing) * 66) = 264px
const LEFT_SIDEBAR_WIDTH = 264;

const SidebarResizeHandle: FC = () => {
    const setRightSidebarWidth = useUIStateStore((s) => s.setRightSidebarWidth);
    const isLeftSidebarOpen = useUIStateStore((s) => s.sidebars["left"]?.isOpen ?? true);

    const handleMouseDown = (e: ReactMouseEvent) => {
        e.preventDefault();

        // Compute effective max before drag starts so it's stable during the gesture
        const occupiedByLeft = isLeftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0;
        const effectiveMax = Math.min(RIGHT_SIDEBAR_MAX_WIDTH, window.innerWidth - occupiedByLeft - MIN_CENTER_WIDTH);

        let lastWidth = 0;

        const handleMouseMove = (moveEvent: MouseEvent) => {
            const newWidth = Math.min(effectiveMax, Math.max(RIGHT_SIDEBAR_MIN_WIDTH, window.innerWidth - moveEvent.clientX));

            lastWidth = newWidth;
            // Direct DOM update avoids React re-renders during drag
            const wrapper = document.querySelector("[data-sidebar-right-wrapper]") as HTMLElement | null;

            if (wrapper) {
                wrapper.style.setProperty("--sidebar-width", `${newWidth}px`);
            }
        };

        const handleMouseUp = () => {
            if (lastWidth > 0) {
                setRightSidebarWidth(lastWidth);
            }

            document.body.style.cursor = "";
            document.body.style.userSelect = "";
            document.removeEventListener("mousemove", handleMouseMove);
            document.removeEventListener("mouseup", handleMouseUp);
        };

        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        document.addEventListener("mousemove", handleMouseMove);
        document.addEventListener("mouseup", handleMouseUp);
    };

    return (
        <div
            aria-hidden="true"
            className="hover:bg-sidebar-border/60 active:bg-sidebar-border absolute top-0 left-0 z-50 h-full w-1 cursor-col-resize transition-colors"
            onMouseDown={handleMouseDown}
        />
    );
};

/** The details panel of a chat that is locked and not unlocked yet: it shows nothing of the chat. */
export const LockedThreadSidebar: FC = () => {
    const { t } = useLingui();

    return (
        <Sidebar
            className="[&>div]:border-border [&>div]:bg-surface-panel top-(--shell-bar-height) h-[calc(100svh-var(--shell-bar-height))] pr-2 pb-2 [&>div]:rounded-[14px] md:[&>div]:border"
            collapsible="offcanvas"
            data-focus-area="panel"
            name="right"
            rail={<SidebarRail name="right" side="right" />}
            side="right"
            variant="inset"
        >
            <SidebarResizeHandle />
            <SidebarContent className="items-center justify-center p-4 text-center">
                <p className="text-muted-foreground text-sm">{t`This chat is locked. Unlock it to see its details.`}</p>
            </SidebarContent>
        </Sidebar>
    );
};

const ThreadSidebar: FC<ThreadSidebarProps> = ({ threadId }) => {
    const { t } = useLingui();
    const storedRightSidebarTab = useChatUIStore((state) => state.activeRightSidebarTab);
    const setActiveRightSidebarTab = useChatUIStore((state) => state.setActiveRightSidebarTab);
    const flaggedModels = useFeatureFlaggedModels();

    const { thread } = useModelCombobox({ threadId });
    const isTextModel = isTextModelId(thread?.model, flaggedModels);
    // The Ask tab exists for text models only: a thread switched to another model falls back to the summary tab. Pins stay,
    // since an image chat's replies are what people pin there. The header reads the same rule (`useThreadContextShown`).
    const isFilesShown = useFilesTabShown(threadId);
    const activeRightSidebarTab = effectiveRightSidebarTab(storedRightSidebarTab, isTextModel, isFilesShown);
    // The Files tab is mounted the first time it is chosen: a tab never opened must not ask the computer for anything, and the
    // first request of an app run shows the person a question.
    const [hasOpenedFiles, setHasOpenedFiles] = useState(false);

    if (activeRightSidebarTab === FILES_TAB && !hasOpenedFiles) {
        setHasOpenedFiles(true);
    }

    return (
        <Sidebar
            className="[&>div]:border-border [&>div]:bg-surface-panel top-(--shell-bar-height) h-[calc(100svh-var(--shell-bar-height))] pr-2 pb-2 [&>div]:rounded-[14px] md:[&>div]:border"
            collapsible="offcanvas"
            data-focus-area="panel"
            name="right"
            rail={<SidebarRail name="right" side="right" />}
            side="right"
            variant="inset"
        >
            <SidebarResizeHandle />
            <SidebarContent className="gap-0 overflow-hidden p-1.5">
                <Tabs className="flex min-h-0 flex-1 flex-col" onValueChange={setActiveRightSidebarTab} value={activeRightSidebarTab}>
                    {/* A narrow panel shows the tabs as icons; the names stay for screen readers. */}
                    <div className="@container">
                        <TabsList className="w-full" variant="default">
                            <TabsTrigger value="summary">
                                <MessageSquare aria-hidden="true" className="size-3.5 @min-[22rem]:mr-1.5" />
                                <span className="@max-[22rem]:sr-only">{t`Thread`}</span>
                            </TabsTrigger>
                            <TabsTrigger value="prompts">
                                <FileText aria-hidden="true" className="size-3.5 @min-[22rem]:mr-1.5" />
                                <span className="@max-[22rem]:sr-only">{t`Prompts`}</span>
                            </TabsTrigger>
                            <TabsTrigger value="variables">
                                <Braces aria-hidden="true" className="size-3.5 @min-[22rem]:mr-1.5" />
                                <span className="@max-[22rem]:sr-only">{t`Variables`}</span>
                            </TabsTrigger>
                            {isTextModel && (
                                <TabsTrigger value={ASIDE_TAB}>
                                    <MessageCircleQuestionIcon aria-hidden="true" className="size-3.5 @min-[22rem]:mr-1.5" />
                                    <span className="@max-[22rem]:sr-only">{t`Ask`}</span>
                                </TabsTrigger>
                            )}
                            <TabsTrigger value="pins">
                                <PinIcon aria-hidden="true" className="size-3.5 @min-[22rem]:mr-1.5" />
                                <span className="@max-[22rem]:sr-only">{t`Pins`}</span>
                            </TabsTrigger>
                            {isFilesShown && (
                                <TabsTrigger value={FILES_TAB}>
                                    <FolderTree aria-hidden="true" className="size-3.5 @min-[22rem]:mr-1.5" />
                                    <span className="@max-[22rem]:sr-only">{t`Files`}</span>
                                </TabsTrigger>
                            )}
                        </TabsList>
                    </div>
                    {/* Relative wrapper gives all tabs the same absolute bounds */}
                    <div className="relative min-h-0 flex-1 overflow-hidden">
                        <Activity mode={activeRightSidebarTab === "summary" ? "visible" : "hidden"}>
                            <TabsContent className="absolute inset-0 overflow-y-auto text-xs/relaxed outline-none" value="summary">
                                <ThreadSummary threadId={threadId} />
                            </TabsContent>
                        </Activity>
                        <Activity mode={activeRightSidebarTab === "prompts" ? "visible" : "hidden"}>
                            <TabsContent className="absolute inset-0 overflow-y-auto" value="prompts">
                                <PromptsSidebarTab threadId={threadId} />
                            </TabsContent>
                        </Activity>
                        <Activity mode={activeRightSidebarTab === "variables" ? "visible" : "hidden"}>
                            <TabsContent className="absolute inset-0 overflow-y-auto" value="variables">
                                {threadId ? (
                                    <ThreadVariablesConfig threadId={threadId} />
                                ) : (
                                    <div className="text-muted-foreground surface-well flex h-full items-center justify-center rounded-[10px] pr-2 pl-1 text-center">
                                        <p className="text-sm">{t`Start a conversation to configure variables.`}</p>
                                    </div>
                                )}
                            </TabsContent>
                        </Activity>
                        {isTextModel && (
                            <Activity mode={activeRightSidebarTab === ASIDE_TAB ? "visible" : "hidden"}>
                                <TabsContent className="absolute inset-0 overflow-y-auto" data-aside-scroll="" value={ASIDE_TAB}>
                                    <AsidePanel threadId={threadId} />
                                </TabsContent>
                            </Activity>
                        )}
                        <Activity mode={activeRightSidebarTab === "pins" ? "visible" : "hidden"}>
                            <TabsContent className="absolute inset-0 overflow-y-auto" value="pins">
                                <PinsSidebarTab threadId={threadId} />
                            </TabsContent>
                        </Activity>
                        {isFilesShown && hasOpenedFiles && threadId !== undefined && (
                            <Activity mode={activeRightSidebarTab === FILES_TAB ? "visible" : "hidden"}>
                                <TabsContent className="absolute inset-0 overflow-hidden" value={FILES_TAB}>
                                    <Suspense fallback={null}>
                                        {/* Keyed by thread: a thread switch never shows the previous thread's tree. */}
                                        <FilesTab key={threadId} threadId={threadId} />
                                    </Suspense>
                                </TabsContent>
                            </Activity>
                        )}
                    </div>
                </Tabs>
            </SidebarContent>
        </Sidebar>
    );
};

export default ThreadSidebar;

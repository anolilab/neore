import { useQuery } from "@lunora/react";
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import ChatView from "@neore/chat-ui/chat/chat-view";
import DocumentArtifact from "@neore/chat-ui/chat/document-artifact";
import PresentationArtifact from "@neore/chat-ui/chat/presentation-artifact";
import type { ToolOutputLoader } from "@neore/chat-ui/chat/tool-output-loader";
import { ToolOutputLoaderProvider } from "@neore/chat-ui/chat/tool-output-loader";
import { FetchableOriginsProvider } from "@neore/ui/components/file-renderers/fetchable-origins-provider";
import { originsOf } from "@neore/ui/hooks/use-fetchable-origins";
import { CircleNotchIcon, FilePlusIcon, GearSixIcon, ListIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";

import { LUNORA_URL } from "@/lib/env";
import { lunora } from "@/lib/lunora-client";
import { browserLanguage, useSettings } from "@/lib/settings";
import type { PageContext } from "@/page-context/build";
import { PageContextError } from "@/page-context/build";
import { capturePage } from "@/page-context/capture";
import { captureOffered } from "@/page-context/page-offer";
import type { QuickAction } from "@/page-context/quick-prompts";
import { languageName, PAGE_QUICK_ACTIONS, quickPrompt } from "@/page-context/quick-prompts";

import { BrandMark } from "../BrandMark";
import { useModels } from "../models/use-models";
import type { ChatSeed } from "../types";
import { sendOfferedPage } from "./offered-send";
import { PageContextChip, PageOfferCard } from "./PageContextChip";
import { useChat } from "./use-chat";
import { usePageOffer } from "./use-page-offer";

interface ChatPageProps {
    /** Pages whose offer was removed: they are not offered again. */
    dismissedPages: ReadonlyArray<string>;
    /** What was typed into the start chat and not sent, from the last visit. */
    initialDraft: string;
    /** Back to the new-chat start. */
    onBack: () => void;
    onDismissPage: (url: string) => void;
    /** Told what the start chat's message box holds, to keep it across a visit to the chats or the settings. */
    onDraftChange: (text: string) => void;
    onNewChat: () => void;
    onOpenSettings: () => void;
    onOpenThreads: () => void;
    onThreadCreated: (threadId: string) => void;
    seed?: ChatSeed;
    threadId: string | null;
    userId: string | undefined;
}

// File previews fetch the backend's signed storage URLs, so its origin is the one the provider admits.
const FETCHABLE_ORIGINS = originsOf(LUNORA_URL);

// A tool output the thread page left out, fetched when its tool view is expanded. The extension sends no unlock proof: it does not
// unlock threads, and the page it shows is refused for a locked thread too.
const loadToolOutput: ToolOutputLoader = async (ref) => {
    const { output } = await lunora.query(api.chat.functions.getToolOutput, {
        messageId: ref.messageId as Id<"messages">,
        threadId: ref.threadId as Id<"threads">,
        toolCallId: ref.toolCallId,
    });

    return output;
};

// No `McpApp`: an app runs in a frame page the web app serves (`apps/web/src/features/chat/mcp-app-frame/`), whose policy depends on what the
// app's server declared. An extension page cannot give one, so a tool with an app shows its result here.
const COMPONENTS = { DocumentArtifact, PresentationArtifact };

const SELECTION_ACTION: Record<QuickAction, QuickAction> = {
    explain: "explain",
    "explain-page": "explain",
    summarize: "summarize",
    "summarize-page": "summarize",
    translate: "translate",
    "translate-page": "translate",
};

const iconButton =
    "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:outline-none";

/** The header of a new chat: the mark, and the way to the chats and the settings. */
function StartHeader({ onOpenSettings, onOpenThreads }: Pick<ChatPageProps, "onOpenSettings" | "onOpenThreads">) {
    return (
        <header className="flex shrink-0 items-center gap-1 px-3 py-2.5">
            <BrandMark className="text-foreground h-[18px] w-[30px]" />
            <span className="flex-1" />
            <button aria-label="Chats" className={iconButton} onClick={onOpenThreads} type="button">
                <ListIcon aria-hidden="true" className="size-4" />
            </button>
            <button aria-label="Settings" className={iconButton} onClick={onOpenSettings} type="button">
                <GearSixIcon aria-hidden="true" className="size-4" />
            </button>
        </header>
    );
}

export function ChatPage({
    dismissedPages,
    initialDraft,
    onBack,
    onDismissPage,
    onDraftChange,
    onNewChat,
    onOpenSettings,
    onOpenThreads,
    onThreadCreated,
    seed,
    threadId,
    userId,
}: ChatPageProps) {
    const settings = useSettings();
    const models = useModels();
    const thread = useQuery(api.chat.functions.getThread, threadId ? { threadId: threadId as Id<"threads"> } : "skip");

    const [chosenModelId, setChosenModelId] = useState<string>();
    const modelId = chosenModelId ?? thread?.model ?? settings?.defaultModelId ?? DEFAULT_CHAT_MODEL;

    const [attached, setAttached] = useState<PageContext | undefined>(seed?.pageContext);
    const [captureStatus, setCaptureStatus] = useState<{ error?: string; pending: boolean }>({ pending: false });
    const [draft, setDraft] = useState<{ id: number; keepTyped?: boolean; text: string }>();
    const [focusRequest, setFocusRequest] = useState<number>();
    const capturingRef = useRef(false);

    const { error, hasMore, isSending, isStopping, isStreaming, loadMore, messages, send, stop } = useChat(threadId, onThreadCreated);

    // The page is offered to a new, empty chat only, and a seed (context menu, shortcut, quick prompt) wins over it.
    const isNewChat = threadId === null && messages.length === 0;
    const rawOffer = usePageOffer(isNewChat && seed === undefined && attached === undefined);
    const offer = rawOffer && !dismissedPages.includes(rawOffer.url) ? rawOffer : undefined;
    const hasPage = offer !== undefined || attached !== undefined;

    // What a send that was started has to ask before it goes out: still here, the same page on offer, the same account.
    const mountedRef = useRef(true);
    const offerUrlRef = useRef<string>(undefined);
    const userIdRef = useRef(userId);

    useEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
        };
    }, []);
    useEffect(() => {
        offerUrlRef.current = offer?.url;
        userIdRef.current = userId;
    }, [offer?.url, userId]);

    const focusBox = () => setFocusRequest((request) => (request ?? 0) + 1);

    const restoreDraft = useCallback((text: string) => {
        // Put the text back in front of what was typed since, so a failed send loses neither.
        setDraft((current) => {
            return { id: (current?.id ?? 0) + 1, keepTyped: true, text };
        });
    }, []);

    // The page on offer is read only now, and only if it is still the page the card shows. Nothing is sent when it cannot be read, or
    // when the person left, removed the page or signed in as someone else while it was read.
    const sendMessage = useCallback(
        async (text: string, { restore }: { restore: boolean }) => {
            if (capturingRef.current) {
                return;
            }

            if (attached || !offer) {
                const sent = await send({ modelId, pageContext: attached, text });

                if (sent) {
                    setAttached(undefined);
                } else if (restore) {
                    restoreDraft(text);
                }

                return;
            }

            capturingRef.current = true;
            setCaptureStatus({ pending: true });

            const startedUser = userId;
            const result = await sendOfferedPage({
                capture: async () => await captureOffered(offer, { capture: capturePage, tabs: chrome.tabs }),
                isCurrent: () => mountedRef.current && offerUrlRef.current === offer.url && userIdRef.current === startedUser,
                send: async (pageContext) => await send({ modelId, pageContext, text }),
            });

            capturingRef.current = false;

            if (!mountedRef.current) {
                return;
            }

            if (result.status === "unreadable") {
                setCaptureStatus({ error: result.message, pending: false });
            } else {
                setCaptureStatus({ pending: false });
            }

            if (result.status === "done" && result.sent) {
                setAttached(undefined);
            } else if (restore) {
                restoreDraft(text);
            }
        },
        [attached, modelId, offer, restoreDraft, send, userId],
    );

    const targetLanguage = languageName(settings?.translateLanguage ?? browserLanguage());
    // With only a selection attached there is no page: the selection's own prompts apply.
    const selectionOnly = attached !== undefined && !attached.text;
    const runQuickAction = (action: QuickAction) => {
        setCaptureStatus({ pending: false });
        void sendMessage(quickPrompt(selectionOnly ? SELECTION_ACTION[action] : action, targetLanguage), { restore: false });
    };

    // A new seed (context menu, shortcut) replaces the attachment; a quick prompt
    // sends straight away, once settings have loaded and decided the model.
    const handledSeed = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (!seed || handledSeed.current === seed.id || settings === undefined) {
            return;
        }

        handledSeed.current = seed.id;
        setAttached(seed.pageContext);
        setCaptureStatus({ pending: false });

        if (seed.autoSend) {
            const { autoSend, pageContext } = seed;

            const sendSeed = async () => {
                if (await send({ modelId, pageContext, text: autoSend })) {
                    setAttached(undefined);
                }
            };

            void sendSeed();
        }
    }, [modelId, seed, send, settings]);

    const attachCurrentPage = async () => {
        setCaptureStatus({ pending: true });

        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

            if (!tab) {
                throw new PageContextError("No active tab.");
            }

            setAttached(await capturePage(tab));
            setCaptureStatus({ pending: false });
        } catch (captureError) {
            setCaptureStatus({
                error: captureError instanceof PageContextError ? captureError.message : "Could not read this page.",
                pending: false,
            });
        }
    };

    // Only the start chat keeps its unsent text for a return from the chats or the settings.
    const keepsDraft = threadId === null && seed === undefined;
    const busy = isSending || isStreaming;
    let status = "";

    if (captureStatus.pending) {
        status = "Reading the page…";
    } else if (isSending) {
        status = "Sending…";
    } else if (isStreaming) {
        status = "Neore is replying…";
    }

    const shownError = error ?? captureStatus.error;

    const notice = (
        <>
            {/* Announced politely; the visual equivalents are the spinner and chips. */}
            <p aria-live="polite" className="sr-only" role="status">
                {status}
            </p>

            {shownError && (
                <div
                    className="border-destructive/30 bg-destructive/10 text-destructive mx-3 mb-2 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs"
                    role="alert"
                >
                    <WarningCircleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span>{shownError}</span>
                </div>
            )}
        </>
    );

    let cardSlot;

    if (attached) {
        cardSlot = (
            <PageContextChip
                context={attached}
                onRemove={() => {
                    setAttached(undefined);
                    focusBox();
                }}
            />
        );
    } else if (offer) {
        cardSlot = (
            <PageOfferCard
                offer={offer}
                onRemove={() => {
                    onDismissPage(offer.url);
                    focusBox();
                }}
            />
        );
    }

    // A chat that is not new has no offer, so it asks: the page is read when the button is pressed. A new chat without a page on
    // offer (not readable, or removed) keeps the button too, which also says how to let Neore read the page.
    const attachButton =
        attached || offer ? undefined : (
            <button
                className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex h-8 items-center gap-1.5 px-2.5 text-xs focus-visible:ring-2 focus-visible:outline-none disabled:opacity-50"
                disabled={captureStatus.pending || busy}
                onClick={() => {
                    void attachCurrentPage();
                }}
                type="button"
            >
                {captureStatus.pending ? (
                    <CircleNotchIcon aria-hidden="true" className="size-3.5 animate-spin" />
                ) : (
                    <FilePlusIcon aria-hidden="true" className="size-3.5" />
                )}
                Attach this page
            </button>
        );

    const isBusy = busy || captureStatus.pending;
    const emptyState = (
        <div className="flex h-full flex-col justify-end gap-3 px-4 pb-4">
            <h2 className="text-2xl leading-tight font-medium tracking-tight text-balance outline-none" data-initial-focus tabIndex={-1}>
                {hasPage ? "What about this page?" : "What are we making today?"}
            </h2>
            {hasPage && (
                <ul aria-label="Quick actions" className="flex flex-wrap gap-2">
                    {PAGE_QUICK_ACTIONS.map(({ action, label }) => (
                        <li key={action}>
                            <button
                                className="border-border hover:bg-accent focus-visible:ring-ring h-8 rounded-full border px-3.5 text-sm focus-visible:ring-2 focus-visible:outline-none disabled:opacity-50"
                                disabled={isBusy}
                                onClick={() => runQuickAction(action)}
                                type="button"
                            >
                                {label}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );

    return (
        <main className="h-full">
            <FetchableOriginsProvider origins={FETCHABLE_ORIGINS}>
                <ToolOutputLoaderProvider value={loadToolOutput}>
                    <ChatView
                        availableModels={models}
                        components={COMPONENTS}
                        composerCardSlot={cardSlot}
                        composerDraft={draft}
                        composerFocusRequest={focusRequest}
                        composerInitialText={keepsDraft ? initialDraft : undefined}
                        composerNotice={notice}
                        composerPlaceholder={offer ? "Ask about this page…" : "Ask anything…"}
                        composerSendBlocked={captureStatus.pending}
                        composerStrip={attachButton}
                        emptyState={threadId === null ? emptyState : undefined}
                        hasMoreMessages={hasMore}
                        header={threadId === null ? <StartHeader onOpenSettings={onOpenSettings} onOpenThreads={onOpenThreads} /> : undefined}
                        isStopping={isStopping}
                        isStreaming={busy}
                        messages={messages}
                        onBack={onBack}
                        onComposerTextChange={keepsDraft ? onDraftChange : undefined}
                        onLoadMoreMessages={loadMore}
                        onNewChat={onNewChat}
                        onSelectModel={setChosenModelId}
                        onSendMessage={(text) => {
                            void sendMessage(text, { restore: true });
                        }}
                        onStop={() => {
                            focusBox();
                            void stop();
                        }}
                        selectedModelId={modelId}
                        thread={{
                            _creationTime: thread?._creationTime ?? 0,
                            _id: threadId ?? "",
                            model: thread?.model,
                            title: thread?.title ?? (threadId ? undefined : "New chat"),
                        }}
                    />
                </ToolOutputLoaderProvider>
            </FetchableOriginsProvider>
        </main>
    );
}

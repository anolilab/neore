import { WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";

import { QuestionCard } from "@/agent-browser/QuestionCard";
import { answerQuestion, useAgentBrowser } from "@/agent-browser/use-agent-browser";
import { WorkingBar } from "@/agent-browser/WorkingBar";
import { AuthPage } from "@/features/auth/AuthPage";
import { ChatPage } from "@/features/chat/ChatPage";
import { SettingsPage } from "@/features/settings/SettingsPage";
import { ThreadsPage } from "@/features/threads/ThreadsPage";
import type { ChatSeed, View } from "@/features/types";
import { useSession } from "@/lib/session";
import { browserLanguage, readSettings } from "@/lib/settings";
import type { PanelRequest } from "@/page-context/panel-request";
import { subscribePanelRequests } from "@/page-context/panel-request";
import { languageName, quickPrompt } from "@/page-context/quick-prompts";

import type { AccountPanel } from "./account-panel";
import { panelFor, startView, subscribeWhileCurrent, withDismissedPage, withDraft, withThreadFor } from "./account-panel";

const newChat = (seed?: ChatSeed): View => {
    return { key: crypto.randomUUID(), seed, threadId: null, type: "chat" };
};

/** Turn a background request into the chat it should open. */
const seedFor = async (request: Exclude<PanelRequest, { kind: "error" }>): Promise<ChatSeed> => {
    if (request.kind === "attach-page") {
        return { id: request.id, pageContext: request.context };
    }

    const { translateLanguage } = await readSettings();

    return {
        autoSend: quickPrompt(request.action, languageName(translateLanguage ?? browserLanguage())),
        id: request.id,
        pageContext: request.context,
    };
};

export default function App() {
    const { data: session, isPending } = useSession();
    const userId = session?.user.id;
    const agentBrowser = useAgentBrowser({ isPending, userId });
    const [panel, setPanel] = useState<AccountPanel>({ activeOrgId: null, dismissedPages: [], draft: "", userId, view: startView(userId) });
    const { activeOrgId, view } = panelFor(panel, userId);
    const setView = useCallback(
        (next: View) => {
            setPanel((current) => {
                return { ...panelFor(current, userId), view: next };
            });
        },
        [userId],
    );
    const setActiveOrgId = useCallback(
        (next: string | null) => {
            setPanel((current) => {
                return { ...panelFor(current, userId), activeOrgId: next };
            });
        },
        [userId],
    );
    const dismissPage = useCallback(
        (url: string) => {
            setPanel((current) => withDismissedPage(panelFor(current, userId), url));
        },
        [userId],
    );
    const keepDraft = useCallback(
        (text: string) => {
            setPanel((current) => withDraft(panelFor(current, userId), text));
        },
        [userId],
    );
    const [notice, setNotice] = useState<string>();
    const isSignedIn = Boolean(session);

    // Context-menu and shortcut requests from the background worker. Only taken
    // once signed in, so a request made while signed out waits for sign-in.
    useEffect(() => {
        if (!isSignedIn) {
            return undefined;
        }

        return subscribeWhileCurrent(subscribePanelRequests, async (request) => {
            if (request.kind === "error") {
                return () => setNotice(request.message);
            }

            const seed = await seedFor(request);

            return () => {
                setNotice(undefined);
                setView(newChat(seed));
            };
        });
    }, [isSignedIn, setView]);

    const chatKey = view.type === "chat" ? view.key : undefined;
    const onThreadCreated = useCallback(
        (threadId: string) => {
            if (chatKey !== undefined) {
                setPanel((current) => withThreadFor(current, userId, chatKey, threadId));
            }
        },
        [chatKey, userId],
    );

    // After a view change focus goes to the new view's heading (or, where it has none, its first control), never staying on what
    // is gone. Not at the first view: the panel opens as it is.
    const viewId = view.type === "chat" ? `chat:${view.key}` : view.type;
    const isFirstView = useRef(true);

    useEffect(() => {
        if (isFirstView.current) {
            isFirstView.current = false;

            return;
        }

        document.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    }, [viewId]);

    if (isPending) {
        return (
            <div className="bg-surface-main text-foreground flex h-screen items-center justify-center" role="status">
                <span className="sr-only">Loading</span>
                <div aria-hidden="true" className="border-muted-foreground size-8 animate-spin rounded-full border-2 border-t-transparent" />
            </div>
        );
    }

    if (!isSignedIn) {
        return <AuthPage />;
    }

    // Back from anywhere is the start: a new chat, with a key of its own so the chat just left is not kept.
    const goStart = () => setView(view.type === "chat" ? newChat() : startView(userId));
    // "New chat" starts clean: what was typed and not sent goes.
    const goNewChat = () => {
        setPanel((current) => {
            return { ...panelFor(current, userId), draft: "", view: newChat() };
        });
    };
    let page;

    if (view.type === "chat") {
        page = (
            <ChatPage
                dismissedPages={panelFor(panel, userId).dismissedPages}
                initialDraft={panelFor(panel, userId).draft}
                key={view.key}
                onBack={goStart}
                onDismissPage={dismissPage}
                onDraftChange={keepDraft}
                onNewChat={goNewChat}
                onOpenSettings={() => setView({ type: "settings" })}
                onOpenThreads={() => setView({ type: "threads" })}
                onThreadCreated={onThreadCreated}
                seed={view.seed}
                threadId={view.threadId}
                userId={userId}
            />
        );
    } else if (view.type === "settings") {
        page = <SettingsPage agentBrowser={agentBrowser} onBack={goStart} />;
    } else {
        page = (
            <ThreadsPage
                activeOrgId={activeOrgId}
                onBack={goStart}
                onNewChat={goNewChat}
                onOpenSettings={() => setView({ type: "settings" })}
                onSelectThread={(threadId) => setView({ key: threadId, threadId, type: "chat" })}
                setActiveOrgId={setActiveOrgId}
            />
        );
    }

    return (
        <div className="bg-surface-main text-foreground flex h-screen flex-col">
            {notice && (
                <div className="border-attention/30 bg-attention/10 text-attention flex items-start gap-2 border-b px-3 py-2 text-xs" role="alert">
                    <WarningCircleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <p className="flex-1">{notice}</p>
                    <button
                        aria-label="Dismiss"
                        className="focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:outline-none"
                        onClick={() => setNotice(undefined)}
                        type="button"
                    >
                        <XIcon aria-hidden="true" className="size-3.5" />
                    </button>
                </div>
            )}
            {agentBrowser.working !== undefined && <WorkingBar onStop={agentBrowser.stop} thread={agentBrowser.working} />}
            <div className="min-h-0 flex-1">{page}</div>
            {agentBrowser.question && (
                <QuestionCard key={agentBrowser.question.question.id} onAnswer={answerQuestion} onStop={agentBrowser.stop} open={agentBrowser.question} />
            )}
        </div>
    );
}

import { usePaginatedQuery, useQuery } from "@lunora/react";
import { api } from "@neore/backend/api";
import OrgSwitcher from "@neore/chat-ui/org-switcher/org-switcher";
import ThreadList from "@neore/chat-ui/threads/thread-list";
import type { Thread } from "@neore/chat-ui/types";
import { ArrowLeftIcon } from "@phosphor-icons/react";

import { useSession } from "@/lib/session";

interface ThreadsPageProps {
    activeOrgId: string | null;
    onBack: () => void;
    onNewChat: () => void;
    onOpenSettings: () => void;
    onSelectThread: (threadId: string) => void;
    setActiveOrgId: (orgId: string | null) => void;
}

export function ThreadsPage({ activeOrgId, onBack, onNewChat, onOpenSettings, onSelectThread, setActiveOrgId }: ThreadsPageProps) {
    const { data: session } = useSession();

    const { loadMore, results, status } = usePaginatedQuery(
        api.chat.functions.getThreads,
        { excludeTemporary: true, organizationId: activeOrgId ?? undefined },
        { initialNumItems: 30 },
    );

    const orgsResult = useQuery(api.auth.organization.listOrganizations, {});

    const threads: Thread[] = (results ?? []).map((thread) => {
        return {
            _creationTime: thread._creationTime,
            _id: thread._id,
            mode: thread.mode,
            model: thread.model,
            organizationId: thread.organizationId,
            pinnedAt: thread.pinnedAt,
            source: thread.source,
            status: thread.status,
            title: thread.title,
        };
    });

    const organizations = (orgsResult?.organizations ?? []).map((organization) => {
        return {
            id: organization.id,
            logo: organization.logo ?? undefined,
            name: organization.name,
            slug: organization.slug,
        };
    });

    return (
        <div className="bg-background flex h-full flex-col">
            <header className="border-border flex shrink-0 items-center gap-1 border-b px-2 py-2">
                <button
                    aria-label="Back"
                    className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:outline-none"
                    onClick={onBack}
                    type="button"
                >
                    <ArrowLeftIcon aria-hidden="true" className="size-4" />
                </button>
                <h1 className="min-w-0 flex-1 truncate ps-1 text-sm font-semibold outline-none" data-initial-focus tabIndex={-1}>
                    Chats
                </h1>
                <OrgSwitcher
                    activeOrgId={activeOrgId}
                    currentUser={{
                        email: session?.user.email ?? "",
                        image: session?.user.image ?? undefined,
                        name: session?.user.name ?? undefined,
                    }}
                    onOpenSettings={onOpenSettings}
                    onSwitch={setActiveOrgId}
                    organizations={organizations}
                    size="sm"
                />
            </header>
            <main className="min-h-0 flex-1">
                <ThreadList
                    hasMore={status === "CanLoadMore"}
                    isLoading={status === "LoadingFirstPage"}
                    onCreateThread={onNewChat}
                    onLoadMore={() => loadMore(20)}
                    onSelect={onSelectThread}
                    threads={threads}
                />
            </main>
        </div>
    );
}

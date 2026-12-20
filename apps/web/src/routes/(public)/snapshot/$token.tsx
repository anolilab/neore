import { msg } from "@lingui/core/macro";
import { api } from "@neore/backend/api";
import { createFileRoute } from "@tanstack/react-router";

import type { ShownThread } from "@/features/chat/sharing/public-thread-message";
import type { SharedThreadStatus } from "@/features/chat/sharing/shared-thread-page";
import SharedThreadPage from "@/features/chat/sharing/shared-thread-page";
import { createLunoraActionQueryOptions } from "@/lib/lunora/crpc";
import { seo } from "@/lib/seo";

interface SnapshotLoaderData {
    description: string;
    expiresAt?: number;
    /** The chat's id, only when the viewer owns it: the page offers Create branch instead of a copy. */
    ownThreadId?: string;
    status: SharedThreadStatus;
    thread: ShownThread | null;
    title: string;
}

const SnapshotRoute = () => {
    const { expiresAt, ownThreadId, status, thread } = Route.useLoaderData();
    const { token } = Route.useParams();

    return <SharedThreadPage snapshot={{ expiresAt, ownThreadId, token }} status={status} thread={thread} />;
};

export const Route = createFileRoute("/(public)/snapshot/$token")({
    component: SnapshotRoute,
    // A snapshot never changes, but its expiry and revocation are decided on every read: do not hold a stale page for long.
    staleTime: 30_000,
    loader: async ({ context, params }): Promise<SnapshotLoaderData> => {
        const { i18n } = context;
        const description = i18n._(msg`A conversation shared from Neore Chat.`);

        try {
            // An action, read as the viewer: a link limited to an organization answers only a signed-in member.
            const snapshot = await context.queryClient.fetchQuery(
                createLunoraActionQueryOptions(context.lunoraClient, api.chat.snapshots.getSnapshot, { token: params.token }),
            );

            if (!snapshot) {
                return { description, status: "unavailable", thread: null, title: i18n._(msg`Conversation not available`) };
            }

            return {
                description,
                expiresAt: snapshot.expiresAt,
                ownThreadId: snapshot.ownThreadId,
                status: "ok",
                thread: { createdAt: snapshot.createdAt, messages: snapshot.messages, title: snapshot.title },
                title: snapshot.title ?? i18n._(msg`Shared snapshot`),
            };
        } catch {
            return { description, status: "error", thread: null, title: i18n._(msg`Shared snapshot`) };
        }
    },
    head: ({ loaderData, match }) => {
        return {
            // The link is a bearer credential: no canonical, no og:url, and noindex keeps it out of search results.
            meta: [
                ...seo({
                    description: loaderData?.description,
                    noIndex: true,
                    title: loaderData?.title ?? match.context.i18n._(msg`Shared snapshot`),
                }),
                // The page's own address is the credential: no request it makes names it. The response header says the same for a page
                // load (`lib/snapshot-link.ts#referrerPolicyFor`); this covers arriving by navigating inside the app.
                { content: "no-referrer", name: "referrer" },
            ],
        };
    },
});

import { useLingui } from "@lingui/react/macro";
import { CONNECTOR_SIGN_IN_FLAG } from "@neore/backend/agent/connector-state-shape";
import type { ThreadOffKind } from "@neore/backend/chat/thread-server-off";
import { threadOffEntry } from "@neore/backend/chat/thread-server-off";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

export interface ThreadConnector {
    icon?: string;
    name: string;
    slug: string;
}

export interface ThreadConnectorOff {
    /** Whether this person owns the open chat and the rollout flag is on: only then can one be turned off for it. */
    available: boolean;
    /** The person's connected apps, read after first paint, only while `available` and only when asked for (`withCatalog`). */
    connectors: ThreadConnector[];
    /** With `"server"`, one of the person's own servers, by the name it is saved under. */
    isOff: (slug: string, kind?: ThreadOffKind) => boolean;
    pending: boolean;
    setOff: (slug: string, off: boolean, kind?: ThreadOffKind) => void;
}

/**
 * The connected apps and own servers the owner turned off for the open chat (`threads.disabledConnectors`), and the way to change that. The list
 * is the chat's, kept on the server and applied to every later run from every client; the owner alone changes it, so a chat that
 * is someone else's, or does not exist yet, offers nothing.
 */
const useThreadConnectorOff = ({ withCatalog = false }: { withCatalog?: boolean } = {}): ThreadConnectorOff => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { thread, threadId } = useChatThread();
    const { data: session } = useAuthSession();
    const enabled = useFeatureFlagEnabled(CONNECTOR_SIGN_IN_FLAG) === true;
    const afterFirstPaint = useAfterFirstPaint();
    const available = enabled && threadId !== undefined && thread?.userId !== undefined && thread.userId === session?.user?.id;
    const { data: catalog } = useQuery({
        ...crpc.connectors.user_connectors.listConnectorCatalog.queryOptions(withCatalog && available ? {} : skipToken, { live: false }),
        enabled: afterFirstPaint,
    });
    const { isPending, mutate } = useMutation({
        ...crpc.chat.thread_servers.setThreadServerOff.mutationOptions(),
        onError: (error) => {
            toast.error(error instanceof Error && error.message ? error.message : t`Could not change the apps this chat uses`);
        },
        // Reads the saved list back into the open chat, so every control shows it.
        onSuccess: async (_data, variables) => {
            await queryClient.invalidateQueries({ queryKey: crpc.chat.functions.getThread.queryKey({ threadId: variables.threadId }) });
        },
    });
    const off = new Set(thread?.disabledConnectors);

    return {
        available,
        // A connection the person ended is not an app the chat could use, so there is nothing to turn off for it.
        connectors: (catalog ?? []).flatMap((entry) =>
            entry.connection !== null && entry.connection.status !== "disconnected"
                ? [{ ...(entry.icon && { icon: entry.icon }), name: entry.name, slug: entry.slug }]
                : [],
        ),
        isOff: (slug, kind = "connector") => {
            const entry = threadOffEntry(kind, slug);

            return entry !== null && off.has(entry);
        },
        pending: isPending,
        setOff: (slug, value, kind = "connector") => {
            if (threadId !== undefined) {
                mutate({ kind, name: slug, off: value, threadId: threadId as Id<"threads"> });
            }
        },
    };
};

export default useThreadConnectorOff;

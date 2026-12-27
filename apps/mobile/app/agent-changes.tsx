import { useRouter } from "expo-router";
import { useCallback } from "react";

import { useAuth } from "@/auth/auth-state";
import { AgentDiff } from "@/chat/agent-changes/diff-screen";
import { agentPatches } from "@/chat/agent-changes/phone-agent-patches";
import { diffComments } from "@/chat/agent-changes/phone-diff-comments";
import { forgetGoneChats } from "@/chat/gone-chats";
import { getClient } from "@/lib/lunora";
import { useOffline } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

/** The diff opened from a chat (`agentPatches.open`). The route names neither the chat nor the file. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function AgentChangesScreen() {
    const router = useRouter();
    const { user } = useAuth();
    const { cache, isOffline, refreshTick, reportRead } = useOffline();

    const userId = user?.id;
    // Locked or deleted elsewhere: the server says which, and the chat behind this screen goes with it.
    const forgetIfGone = useCallback(
        (threadId: string) => {
            settleQuietly(forgetGoneChats(getClient(), { cache, userId }, [threadId]));
        },
        [cache, userId],
    );

    // An answer proves the connection, whatever the phone says of its network.
    const reportAnswer = useCallback(() => {
        reportRead("succeeded");
    }, [reportRead]);

    return <AgentDiff comments={diffComments} isOffline={isOffline} onLeave={router.back} onRead={reportAnswer} onRefused={forgetIfGone} patches={agentPatches} refreshTick={refreshTick} />;
}

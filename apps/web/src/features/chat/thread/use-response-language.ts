"use client";

import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { getValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { mapNavigatorLanguage } from "@/features/chat/core/utils/language-utilities";
import { useCRPC } from "@/lib/lunora/crpc";

/**
 * The language the assistant answers in for this chat, and the one it would answer in with no choice made for the chat: what
 * the response language selector shows, and what the composer's options button compares it with.
 * Priority: pending language (a new chat) > the chat's language > the account's language > the browser's > English (US).
 */
const useResponseLanguage = (): { defaultLanguage: string | undefined; language: string } => {
    const crpc = useCRPC();
    const { threadId } = useChatThread();
    const validThreadId = getValidThreadId(threadId);
    const { data: threadData } = useQuery(crpc.chat.functions.getThread.queryOptions(validThreadId ? { threadId: validThreadId } : skipToken));
    const { data: userSettings, isPending: isSettingsPending } = useUserSettings();
    const pendingLanguage = useModelStore((state) => state.pendingSettings?.language);

    const threadLanguage = (threadData as { language?: string } | undefined)?.language;
    const userLanguage = userSettings?.language as string | undefined;

    // Use state for navigator language to avoid hydration mismatch
    // Server renders with undefined, client updates after mount
    const [navigatorLanguage, setNavigatorLanguage] = useState<string | undefined>(undefined);

    useEffect(() => {
        // Only set navigator language on client after hydration
        if (typeof navigator !== "undefined" && navigator.language) {
            setNavigatorLanguage(mapNavigatorLanguage(navigator.language));
        }
    }, []);

    // Not known until the account's settings have loaded and, without one, the browser's language is read: a comparison before then would flash a mark.
    const isDefaultKnown = !isSettingsPending && (Boolean(userLanguage) || navigatorLanguage !== undefined);
    const defaultLanguage = userLanguage || navigatorLanguage || "en-US";

    return { defaultLanguage: isDefaultKnown ? defaultLanguage : undefined, language: pendingLanguage || threadLanguage || defaultLanguage };
};

export default useResponseLanguage;

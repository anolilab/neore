"use client";

import { api } from "@neore/backend/api";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { useAction } from "@/lib/lunora/crpc";

/** What a draft that starts `/slug` hands to a skill: which of the message's picks the run replaces. */
export interface QueuedSkillControls {
    /** The skill's own preferred model, when the run would use it. */
    modelId?: string;
    /** Reads the settings again after a failed read. */
    retry: () => void;
    /** The skill configures a search mode, which replaces the message's pick. */
    searchMode: boolean;
    /** `loading` and `failed` leave both picks held back: what the skill sets is not known. `none` is no skill at all. */
    state: "failed" | "loading" | "none" | "ready";
}

const SLUG_AT_START = /^\s*\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s|$)/;

/** The slug of the skill a draft invokes, when it starts with `/slug`. */
export const skillSlugOf = (draft: string): string | undefined => SLUG_AT_START.exec(draft)?.[1];

const NO_SKILL = { modelId: undefined, retry: () => undefined, searchMode: false, state: "none" } as const satisfies QueuedSkillControls;

/** How long a slug stays unchanged before it is looked up, so a slug typed letter by letter is read once. */
const SLUG_SETTLE_MS = 400;

/**
 * Which of a queued message's model and search mode its skill sets. The server answers it in the chat's own context, as the
 * run resolves the skill (`resolveSkillsForRun`): the caller's own skill first, then an installed or shared one, and the
 * unsaved test-drive draft attached to a temporary thread when no saved skill matches (or none is named). Only the model the
 * run would use and the search mode come back. While it answers, and after a failed read, both picks are held back.
 *
 * Call it only where the pickers are offered: it reads nothing otherwise.
 */
const useQueuedSkillControls = (draft: string): QueuedSkillControls => {
    const slug = skillSlugOf(draft);
    const { thread, threadId } = useChatThread();
    const getSettings = useAction(api.skills.functions.getQueuedSkillSettings);
    const { data: session } = useAuthSession();
    const [settled, setSettled] = useState<string | undefined>();
    // A test drive's draft applies to a message that names no skill: such a thread is read whatever the text.
    const testDrive = thread?.isTemporary === true;
    const relevant = Boolean(threadId) && (slug !== undefined || testDrive);
    const stable = settled === slug;

    useEffect(() => {
        const timer = setTimeout(() => {
            setSettled(slug);
        }, SLUG_SETTLE_MS);

        return () => {
            clearTimeout(timer);
        };
    }, [slug]);

    const query = useQuery({
        enabled: relevant && stable,
        queryFn: async () => await getSettings({ slug: settled, threadId: threadId as string }),
        queryKey: ["queued-skill-settings", session?.user?.id ?? null, session?.session?.activeOrganizationId ?? null, threadId, settled ?? null],
        retry: false,
        staleTime: 60_000,
    });

    if (!relevant) {
        return NO_SKILL;
    }

    const retry = () => {
        void query.refetch();
    };

    if (query.isError) {
        return { modelId: undefined, retry, searchMode: true, state: "failed" };
    }

    if (!stable || query.data === undefined) {
        return { modelId: undefined, retry, searchMode: true, state: "loading" };
    }

    return { modelId: query.data.modelId, retry, searchMode: query.data.searchMode !== undefined, state: "ready" };
};

export default useQueuedSkillControls;

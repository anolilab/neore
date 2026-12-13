"use client";

import { enabledModelOf } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import type { Doc } from "@neore/backend/dataModel";
import type { StoredRow } from "@neore/backend/stored-row";
import { useQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useAction } from "@/lib/lunora/crpc";

type SavedSkill = StoredRow<Doc<"skills">>;

/** What a draft that starts `/slug` hands to a skill: which of the message's picks the run replaces. */
export interface QueuedSkillControls {
    /** The skill's own preferred model, when it can replace the message's pick (`resolveSkillModel` in `skills/slash-command.ts`). */
    modelId?: string;
    /** Reads the skill list again after a failed read. */
    retry: () => void;
    /** The skill configures a search mode, which replaces the message's pick (`chat/execute.ts`). */
    searchMode: boolean;
    /** `loading` and `failed` leave both picks held back: what the skill sets is not known. `none` is no skill at all. */
    state: "failed" | "loading" | "none" | "ready";
}

const SLUG_AT_START = /^\s*\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s|$)/;

/** The slug of the skill a draft invokes, when it starts with `/slug`. */
export const skillSlugOf = (draft: string): string | undefined => SLUG_AT_START.exec(draft)?.[1];

const NO_SKILL = { modelId: undefined, retry: () => undefined, searchMode: false, state: "none" } as const satisfies QueuedSkillControls;

/**
 * The same test the run applies to a skill's `preferredModel`: a platform text model the caller could have picked anyway.
 * A guest, a `custom:` id (the skill owner's endpoint), a disabled or listed-only model leaves the message's own model.
 */
const usableSkillModel = (preferred: string | undefined, isAnonymous: boolean): string | undefined => {
    if (!preferred || isAnonymous || preferred.startsWith("custom:")) {
        return undefined;
    }

    const definition = enabledModelOf(preferred, { mode: "text" });

    return definition === undefined || definition.provider === "external" ? undefined : preferred;
};

/**
 * Which of a queued message's model and search mode its skill sets, read from the person's skills (as the slash menu reads
 * them) with the run's own rules: the caller's own skill first, and a skill model only when the run would use it. One read of
 * the list serves every slug typed, keyed by account and organization; it is not made until a draft starts with `/slug`. A
 * slash word that is no skill is plain text, so both stay the message's. Not read: a test-drive draft attached to the thread,
 * which the run uses when the word names no skill.
 *
 * Call it only where the pickers are offered: it reads nothing otherwise.
 */
const useQueuedSkillControls = (draft: string): QueuedSkillControls => {
    const slug = skillSlugOf(draft);
    const getSkills = useAction(api.skills.functions.getSkills);
    const { data: session } = useAuthSession();
    const { isAnonymous } = useIsAnonymous();
    const userId = session?.user?.id ?? null;
    const organizationId = session?.session?.activeOrganizationId ?? null;
    const query = useQuery({
        enabled: slug !== undefined,
        queryFn: async () => (await getSkills({ sortBy: "recent" })) as SavedSkill[],
        queryKey: ["queued-skill-settings", userId, organizationId],
        retry: false,
        staleTime: 60_000,
    });

    if (slug === undefined) {
        return NO_SKILL;
    }

    const retry = () => {
        void query.refetch();
    };

    if (query.isError) {
        return { modelId: undefined, retry, searchMode: true, state: "failed" };
    }

    if (query.data === undefined) {
        return { modelId: undefined, retry, searchMode: true, state: "loading" };
    }

    const matches = query.data.filter((entry) => entry.slug === slug);
    const skill = matches.find((entry) => entry.userId === userId) ?? matches[0];

    if (skill === undefined) {
        return NO_SKILL;
    }

    return {
        modelId: usableSkillModel(skill.config?.preferredModel, isAnonymous),
        retry,
        searchMode: Boolean(skill.config?.searchMode),
        state: "ready",
    };
};

export default useQueuedSkillControls;

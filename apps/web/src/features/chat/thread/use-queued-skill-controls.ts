"use client";

import { api } from "@neore/backend/api";
import type { Doc } from "@neore/backend/dataModel";
import type { StoredRow } from "@neore/backend/stored-row";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useLunoraActionOptions } from "@/lib/lunora/crpc";

type SavedSkill = StoredRow<Doc<"skills">>;

/** What a draft that starts `/slug` hands to a skill: what the skill sets decides which of the message's picks the run replaces. */
export interface QueuedSkillControls {
    /** The slug is one of the person's skills and its settings are read. Until then both picks count as controlled. */
    known: boolean;
    /** The skill names a preferred model, which replaces the message's pick (`chat/execute.ts`). */
    model: boolean;
    /** The skill configures a search mode, which replaces the message's pick (`chat/execute.ts`). */
    searchMode: boolean;
    /** The draft invokes a skill (`/slug` first), whose settings may or may not be known yet. */
    skill: boolean;
}

const SLUG_AT_START = /^\s*\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s|$)/;

const NO_SKILL: QueuedSkillControls = { known: true, model: false, searchMode: false, skill: false };

/**
 * Which of a queued message's model and search mode its skill controls, read from the person's skills (as the slash menu
 * reads them). A slash word that is no skill is plain text, so both stay the message's. While the skills load, and if they
 * cannot be read, both are held back rather than offered and then replaced at run time.
 */
const useQueuedSkillControls = (draft: string): QueuedSkillControls => {
    const slug = SLUG_AT_START.exec(draft)?.[1];
    const { mutateAsync: getSkills } = useMutation({ ...useLunoraActionOptions(api.skills.functions.getSkills), networkMode: "always" });
    const [loaded, setLoaded] = useState<"failed" | { skills: SavedSkill[] }>();

    useEffect(() => {
        if (slug === undefined || loaded !== undefined) {
            return undefined;
        }

        let cancelled = false;

        getSkills({ sortBy: "recent" })
            .then((result) => {
                if (!cancelled) {
                    setLoaded({ skills: result as SavedSkill[] });
                }

                return undefined;
            })
            .catch(() => {
                if (!cancelled) {
                    setLoaded("failed");
                }
            });

        return () => {
            cancelled = true;
        };
    }, [getSkills, loaded, slug]);

    if (slug === undefined) {
        return NO_SKILL;
    }

    if (loaded === undefined || loaded === "failed") {
        return { known: false, model: true, searchMode: true, skill: true };
    }

    const skill = loaded.skills.find((entry) => entry.slug === slug);

    if (skill === undefined) {
        return NO_SKILL;
    }

    return { known: true, model: Boolean(skill.config?.preferredModel), searchMode: Boolean(skill.config?.searchMode), skill: true };
};

export default useQueuedSkillControls;

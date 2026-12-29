import { v } from "lunorash/server";

import { MAX_ENABLED_SKILLS } from "../skills/constants";

/**
 * Which skills a bot's runs list and may invoke (`bots.skillSelection`; absent = the user's enabled skills, as in a plain
 * chat). `shared`: the enabled skills, less `exclude`, plus `include`. `only`: exactly `include`. An `include` skill may be
 * off in plain chats: the bot turns it on for itself.
 */
export interface BotSkillSelection {
    exclude: string[];
    include: string[];
    mode: "only" | "shared";
}

export const vSkillSelection = v.object({
    exclude: v.array(v.id("skills")),
    include: v.array(v.id("skills")),
    mode: v.union(v.literal("shared"), v.literal("only")),
});

/** A selection as a client sends it: each list capped at the run's skill limit. */
export const vSkillSelectionInput = v.object({
    exclude: v.array(v.id("skills")).max(MAX_ENABLED_SKILLS),
    include: v.array(v.id("skills")).max(MAX_ENABLED_SKILLS),
    mode: v.union(v.literal("shared"), v.literal("only")),
});

/** A selection with each list's repeats gone, an included skill never also excluded, and `exclude` empty in `only` mode. */
export const normalizeSkillSelection = <Id extends string>(selection: { exclude: Id[]; include: Id[]; mode: "only" | "shared" }) => {
    const include = [...new Set(selection.include)];
    const exclude = selection.mode === "only" ? [] : [...new Set(selection.exclude)].filter((id) => !include.includes(id));

    return { exclude, include, mode: selection.mode };
};

/**
 * What a person's choice of skills for a project (`projects/skill-choice.ts`) leaves of a run's set. It only narrows. `enabledChosen`: the
 * chosen skills that are switched on, which a plain chat, or a bot that shares them, lists.
 */
export const withinProjectChoice = (
    selection: BotSkillSelection | undefined,
    chosen: ReadonlyArray<string>,
    enabledChosen: ReadonlyArray<string>,
): BotSkillSelection => {
    const included = (selection?.include ?? []).filter((id) => chosen.includes(id));
    const shared = selection?.mode === "only" ? [] : enabledChosen.filter((id) => !selection?.exclude.includes(id));

    return { exclude: [], include: [...new Set([...included, ...shared])], mode: "only" };
};

/** Whether a skill is in the bot's set, whatever the list's cap: `enabled` is the user's `userSkills` row's state. */
export const inSkillSet = (selection: BotSkillSelection, skillId: string, enabled: boolean): boolean =>
    selection.include.includes(skillId) || (selection.mode === "shared" && enabled && !selection.exclude.includes(skillId));

/**
 * The skill ids a run lists, in order: `include` first, then the enabled skills the selection keeps, cut at
 * {@link MAX_ENABLED_SKILLS}. `enabled` is the user's enabled list as a plain chat reads it.
 */
export const botSkillIds = (selection: BotSkillSelection | undefined, enabled: ReadonlyArray<string>): string[] => {
    if (selection === undefined) {
        return enabled.slice(0, MAX_ENABLED_SKILLS);
    }

    const kept = selection.mode === "only" ? [] : enabled.filter((id) => !selection.exclude.includes(id));

    return [...new Set([...selection.include, ...kept])].slice(0, MAX_ENABLED_SKILLS);
};

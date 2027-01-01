/**
 * The content hash of one plugin entry. Install stores it on the child's link, and update compares it with the child's
 * live hash, so the two must be computed from the same fields. A skill's content is its content fields only (the owner,
 * flags and ids on its row are not content), so the file's entry and the row are read through the same field list.
 */
import { stripHiddenText } from "@neore/ai/utils";

import { DEFAULT_GROUP_TITLE } from "../chat/group/functions";
import type { PlanEntry } from "../skills/bundle-plan";
import { contentHash } from "./logic";

/** The fields of a skill that the file defines. */
export interface SkillContent {
    category?: string;
    config?: unknown;
    description: string;
    icon?: string;
    instructions: string;
    name: string;
    slug: string;
    tags?: string[];
    variables?: unknown;
    version?: string;
}

/** A skill's content, with only the fields the file defines. */
export const skillContent = (source: SkillContent): SkillContent => {
    return {
        category: source.category,
        config: source.config,
        description: source.description,
        icon: source.icon,
        instructions: source.instructions,
        name: source.name,
        slug: source.slug,
        tags: source.tags,
        variables: source.variables,
        version: source.version,
    };
};

/** The fields of a trigger that the file defines and its row stores as written. */
export interface TriggerContent {
    botComputer?: boolean;
    botId?: string;
    // Set by the person after install, as `deliverTo` is: an update would put words of the plugin's in front of an agent on their computer.
    computerAgent?: unknown;
    cronExpression?: string;
    // `deliverTo` and `precheck` are set by the person after install (a plugin file never sets them), so a change to either reads as an edit.
    // Run state (`precheckState`, `precheckSeen`, `precheckHolder`, `precheckUnreadable`) and `checksFirst` (derived from `precheck`) stay out.
    deliverTo?: string;
    description?: string;
    eventSource?: unknown;
    filters?: unknown;
    inputTemplate?: string;
    model?: string;
    name: string;
    precheck?: unknown;
    quietWhenEmpty?: boolean;
    searchMode?: string;
    systemPrompt?: string;
    timezone?: string;
    // Set by the person after install, as `deliverTo` is: a routine switched to follow their zone reads as edited.
    timezoneMode?: string;
    type: string;
    webhookSignatureScheme?: string;
}

/** A trigger's content, with only the fields the file defines. */
export const triggerContent = (source: TriggerContent): TriggerContent => {
    return {
        botComputer: source.botComputer,
        botId: source.botId,
        computerAgent: source.computerAgent,
        cronExpression: source.cronExpression,
        deliverTo: source.deliverTo,
        description: source.description,
        eventSource: source.eventSource,
        filters: source.filters,
        inputTemplate: source.inputTemplate,
        model: source.model,
        name: source.name,
        precheck: source.precheck,
        quietWhenEmpty: source.quietWhenEmpty,
        searchMode: source.searchMode,
        systemPrompt: source.systemPrompt,
        timezone: source.timezone,
        timezoneMode: source.timezoneMode,
        type: source.type,
        webhookSignatureScheme: source.webhookSignatureScheme,
    };
};

/** A trigger's live hash, read back from its row. A row that stores a field differently from the file reads as edited, which is the safe side. */
export const triggerRowHash = async (row: TriggerContent): Promise<string> => await contentHash(triggerContent(row));

/** The hash of an entry as the file defines it. A skill and a trigger are hashed over their content fields, the way their rows are. */
export const entryHash = async (entry: PlanEntry): Promise<string> => {
    if (entry.plan?.kind === "skill") {
        return await contentHash(skillContent(entry.plan.create));
    }

    if (entry.plan?.kind === "trigger") {
        const create = entry.plan.create as TriggerContent;

        // Trigger creation stores the prompt fields without hidden characters; the hash is over what the row will hold.
        return await contentHash(
            triggerContent({
                ...create,
                inputTemplate: create.inputTemplate === undefined ? undefined : stripHiddenText(create.inputTemplate).text,
                systemPrompt: create.systemPrompt === undefined ? undefined : stripHiddenText(create.systemPrompt).text,
                // Creation stores the time zone trimmed, and none when it is empty.
                timezone: create.timezone?.trim() || undefined,
                // A webhook without a scheme is stored as "timestamped" (`webhookSetup`); other types store none.
                webhookSignatureScheme: create.type === "webhook" ? (create.webhookSignatureScheme ?? "timestamped") : create.webhookSignatureScheme,
            }),
        );
    }

    if (entry.plan?.kind === "group") {
        return await contentHash(groupContent(entry.plan.create));
    }

    // An entry the planner could not plan has no content, so it hashes as nothing.
    return await contentHash(null);
};

/**
 * The hash an update compares to the installed one. An entry that cannot be planned now (its model was retired since the install) is
 * hashed over its content as the file defines it, so an unchanged one reads as "same" instead of blocking the update; a changed one
 * still differs, and still needs a plan.
 */
export const incomingEntryHash = async (entry: PlanEntry): Promise<string> =>
    await entryHash(entry.plan === undefined && entry.draft !== undefined ? { ...entry, plan: entry.draft } : entry);

/** A skill's live hash, read back from its row. */
export const skillRowHash = async (row: SkillContent): Promise<string> => await contentHash(skillContent(row));

/** A group's title as stored: trimmed, at most 200 characters, and the default when it is empty. */
export const normalizeGroupTitle = (title: string | undefined): string => title?.trim().slice(0, 200) || DEFAULT_GROUP_TITLE;

/** The fields of a group the file defines. Participants are named by their entry keys, as the file names them. */
export interface GroupContent {
    debateRounds?: number;
    mode: string;
    model: string;
    participantKeys: string[];
    synthesizerKey?: string;
    title: string;
}

/** A group's content as the file defines it. */
export const groupContent = (source: {
    debateRounds?: number;
    mode: string;
    model: string;
    participantKeys: string[];
    synthesizerKey?: string;
    title: string;
}): GroupContent => {
    return {
        debateRounds: source.debateRounds,
        mode: source.mode,
        model: source.model,
        participantKeys: [...source.participantKeys],
        synthesizerKey: source.synthesizerKey,
        title: normalizeGroupTitle(source.title),
    };
};

/**
 * A group's live hash, read back from its thread. Each stored participant is mapped to its plugin entry key. A participant that
 * is not a plugin skill maps to an "unmapped" key, so a swapped-in skill reads as an edit.
 */
export const groupRowHash = async (
    row: {
        debateRounds?: number;
        mode: string;
        model: string;
        participants: { skillId: string }[];
        synthesizerSkillId?: string;
        title?: string;
    },
    keyOf: (skillId: string) => string | undefined,
): Promise<string> => {
    const mapped = (skillId: string): string => keyOf(skillId) ?? `unmapped:${skillId}`;

    return await contentHash(
        groupContent({
            debateRounds: row.debateRounds,
            mode: row.mode,
            model: row.model,
            participantKeys: row.participants.map((participant) => mapped(participant.skillId)),
            synthesizerKey: row.synthesizerSkillId === undefined ? undefined : mapped(row.synthesizerSkillId),
            title: row.title ?? "",
        }),
    );
};

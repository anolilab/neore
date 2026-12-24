/**
 * What a suggestion sends, and how the review shows it: only what changed, every change on a line of its own, and every character
 * that would not be seen written out. Text nobody can read is how a bad instruction passes a review.
 */
import { findHiddenText } from "@neore/ai/utils";

import type { DiffLine } from "./skill-builder";
import { diffLines } from "./skill-builder";
import type { EditableSkill, SkillFormValues, SkillVariable } from "./skill-form";
import { toSkillPayload } from "./skill-form";

export interface SkillSuggestionContent {
    config?: EditableSkill["config"];
    instructions?: string;
    note?: string;
    variables?: SkillVariable[];
}

/** The suggest form's values as `createSkillProposal` arguments: the instructions only when the words differ. */
export const toSuggestionArgs = (values: SkillFormValues, skill: EditableSkill): SkillSuggestionContent & { baseVersion: number } => {
    const payload = toSkillPayload(values, skill.config);
    const note = values.note.trim();

    return {
        // The version the form started from: the server refuses one that has moved.
        baseVersion: skill.currentVersion || 1,
        config: payload.config,
        ...(payload.instructions !== skill.instructions.trim() && { instructions: payload.instructions }),
        ...(note && { note }),
        variables: payload.variables,
    };
};

const hiddenName = (character: string): string => `⟨U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`;

/** The text with each character that draws nothing, or reorders its neighbours, written as its code point. */
export const revealHidden = (text: string): { count: number; text: string } => {
    const found = findHiddenText(text);
    let shown = "";
    let from = 0;

    for (const { index, length } of found) {
        shown += text.slice(from, index) + hiddenName(text.slice(index, index + length));
        from = index + length;
    }

    return { count: found.length, text: shown + text.slice(from) };
};

export type SuggestionField = "instructions" | "preferredModel" | "reasoningEffort" | "searchMode" | "tools" | "variables" | "voice";

export interface SuggestionChange {
    field: SuggestionField;
    lines: DiffLine[];
}

/** Each variable on a line of its own, spelled so two different ones never read the same: quoted, with line breaks escaped. */
const variablesText = (variables: ReadonlyArray<SkillVariable> | undefined): string =>
    (variables ?? []).map(({ defaultValue, description, name, required }) => JSON.stringify({ name, required, defaultValue, description })).join("\n");

const toolsText = (config: EditableSkill["config"]): string =>
    [...(config?.additionalTools ?? []).map((tool) => `+ ${tool}`), ...(config?.disabledTools ?? []).map((tool) => `- ${tool}`)].join("\n");

const settingText = (value: number | string | undefined): string => (value === undefined ? "" : String(value));

/** Each part of the skill the suggestion changes, and how many characters in it would not be seen. */
export const buildSuggestionDiff = (current: SkillSuggestionContent, suggestion: SkillSuggestionContent): { changes: SuggestionChange[]; hidden: number } => {
    const config = suggestion.config ?? current.config;
    const parts: [SuggestionField, string, string][] = [
        ["instructions", current.instructions ?? "", suggestion.instructions ?? current.instructions ?? ""],
        ["variables", variablesText(current.variables), variablesText(suggestion.variables ?? current.variables)],
        ["preferredModel", settingText(current.config?.preferredModel), settingText(config?.preferredModel)],
        ["reasoningEffort", settingText(current.config?.reasoningEffort), settingText(config?.reasoningEffort)],
        ["searchMode", settingText(current.config?.searchMode), settingText(config?.searchMode)],
        ["voice", settingText(current.config?.voice), settingText(config?.voice)],
        ["tools", toolsText(current.config), toolsText(config)],
    ];
    let hidden = 0;
    const changes: SuggestionChange[] = [];

    for (const [field, before, after] of parts) {
        if (before === after) {
            continue;
        }

        hidden += revealHidden(after).count;
        // Compared as written, and only then spelled out: spelled out first, a hidden character and its own code point written as
        // text would read as the same line.
        changes.push({
            field,
            lines: diffLines(before, after).map((line) => {
                return { ...line, text: revealHidden(line.text).text };
            }),
        });
    }

    return { changes, hidden };
};

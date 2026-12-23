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
export const toSuggestionArgs = (values: SkillFormValues, skill: EditableSkill): SkillSuggestionContent => {
    const payload = toSkillPayload(values, skill.config);
    const note = values.note.trim();

    return {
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

const variableLine = (variable: SkillVariable): string =>
    [
        variable.name,
        variable.required ? "*" : "",
        variable.defaultValue ? ` = ${variable.defaultValue}` : "",
        variable.description ? ` (${variable.description})` : "",
    ].join("");

const variablesText = (variables: ReadonlyArray<SkillVariable> | undefined): string => (variables ?? []).map((variable) => variableLine(variable)).join("\n");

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

        const next = revealHidden(after);

        hidden += next.count;
        changes.push({ field, lines: diffLines(revealHidden(before).text, next.text) });
    }

    return { changes, hidden };
};

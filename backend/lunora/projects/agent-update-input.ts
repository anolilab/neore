/**
 * What the `updateProject` tool may ask for, checked by its input schema (a call that fails never reaches an approval card) and
 * again by the write, and how a change of the instructions applies to the project's rule files. Pure.
 */
import { LunoraError } from "lunorash/server";

import { storedFieldProblem, storedTextProblem } from "../chat/lib/stored-text";
import { MAX_RULE_TITLE_LENGTH } from "./rule-file-limits";
import type { RuleFile } from "./rule-files";

export const UPDATE_PROJECT_TOOL_NAME = "updateProject";

export const PROJECT_UPDATE_LIMITS = { description: 2000, instructions: 10_000, name: 200 } as const;

export interface ProjectUpdateInput {
    /** A new rule file every chat of the project reads. */
    addInstructions?: { text: string; title: string };
    /** Empty removes it. */
    description?: string;
    /** One passage of the instructions, replaced. An empty `newText` removes it. */
    editInstructions?: { newText: string; oldText: string };
    name?: string;
}

/** Whether the call changes text that later runs follow, rather than what the project is called. */
export const changesInstructions = ({ addInstructions, editInstructions }: ProjectUpdateInput): boolean =>
    addInstructions !== undefined || editInstructions !== undefined;

/** Why the call cannot be stored as written, or `undefined` when it can. */
export const projectUpdateProblem = (input: ProjectUpdateInput): string | undefined => {
    const { addInstructions, description, editInstructions, name } = input;
    const changes = [name !== undefined || description !== undefined, addInstructions !== undefined, editInstructions !== undefined];

    // The rule files and the project's row are written apart, so a call that changed both could be saved by half.
    if (changes.filter(Boolean).length !== 1) {
        return "Give one kind of change per call: name and description, addInstructions, or editInstructions";
    }

    if (addInstructions) {
        return (
            storedFieldProblem("The title", addInstructions.title, MAX_RULE_TITLE_LENGTH) ??
            storedFieldProblem("The instructions", addInstructions.text, PROJECT_UPDATE_LIMITS.instructions, true)
        );
    }

    if (editInstructions) {
        const { newText, oldText } = editInstructions;

        if (oldText.trim() === "" || oldText === newText) {
            return "oldText must be a passage of the instructions, and newText must differ from it";
        }

        return Math.max(newText.length, oldText.length) > PROJECT_UPDATE_LIMITS.instructions
            ? `An edit covers at most ${String(PROJECT_UPDATE_LIMITS.instructions)} characters`
            : storedTextProblem("The instructions", newText);
    }

    return (
        (name === undefined ? undefined : storedFieldProblem("The name", name, PROJECT_UPDATE_LIMITS.name)) ??
        (description ? storedFieldProblem("The description", description, PROJECT_UPDATE_LIMITS.description, true) : undefined)
    );
};

/** The project's rule files with the call's change applied, refused (BAD_REQUEST) when it does not fit them as they are now. */
export const changedRuleFiles = (files: RuleFile[], input: ProjectUpdateInput, newId: string): RuleFile[] => {
    const { addInstructions, editInstructions } = input;

    if (addInstructions) {
        const { text, title } = addInstructions;

        const titled = files.find((file) => file.title.trim().toLowerCase() === title.toLowerCase());

        // Saved by an earlier try whose answer was lost: the write of the files does not roll back with a call that failed after it.
        if (titled?.content === text) {
            return files;
        }

        if (titled) {
            throw new LunoraError(
                "BAD_REQUEST",
                `The project already has instructions titled "${title}". Change them with editInstructions, or choose another title.`,
            );
        }

        return [...files, { content: text, id: newId, mode: "always", title }];
    }

    if (!editInstructions) {
        return files;
    }

    const { newText, oldText } = editInstructions;
    const places = files.reduce((total, file) => total + file.content.split(oldText).length - 1, 0);

    if (places !== 1) {
        throw new LunoraError(
            "BAD_REQUEST",
            places === 0
                ? "oldText is not in the project's instructions as they are now. Copy the passage exactly; it may have changed since this chat read it."
                : "oldText appears more than once in the project's instructions. Give a longer passage that appears once.",
        );
    }

    // The new text through a function: as a replacement string, `$&` in it would read as a pattern.
    return files.map((file) => (file.content.includes(oldText) ? { ...file, content: file.content.replace(oldText, () => newText) } : file));
};

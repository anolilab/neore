/** How a suggested rule-file change reads in its review: each part that differs, line by line, hidden characters written out. */
import type { DiffLine } from "@/features/skills/lib/skill-builder";
import { diffLines } from "@/features/skills/lib/skill-builder";
import { revealHidden } from "@/lib/reveal-hidden";

export type RuleFileMode = "always" | "auto" | "glob";

export interface SuggestedRuleFile {
    content: string;
    description?: string;
    globs?: string[];
    id: string;
    mode: RuleFileMode;
    title: string;
}

export type RuleFilePart = "content" | "description" | "mode" | "patterns" | "title";

/**
 * The changed parts between the file as it is (`undefined` for a new one) and as suggested (`undefined` for a removal), and how
 * many characters in the suggested text would not be seen.
 */
export const buildRuleFileDiff = (
    current: SuggestedRuleFile | undefined,
    suggested: SuggestedRuleFile | undefined,
    modeLabels: Record<RuleFileMode, string>,
): { changes: { field: RuleFilePart; lines: DiffLine[] }[]; hidden: number } => {
    const textOf = (file: SuggestedRuleFile | undefined): Record<RuleFilePart, string> => {
        return {
            content: file?.content ?? "",
            description: file?.description ?? "",
            mode: file ? modeLabels[file.mode] : "",
            // Quoted, so a pattern with a line break cannot read as two.
            patterns: (file?.globs ?? []).map((glob) => JSON.stringify(glob)).join("\n"),
            title: file?.title ?? "",
        };
    };
    const before = textOf(current);
    const after = textOf(suggested);
    const changes: { field: RuleFilePart; lines: DiffLine[] }[] = [];
    let hidden = 0;

    for (const field of ["title", "mode", "patterns", "description", "content"] as const) {
        if (before[field] === after[field]) {
            continue;
        }

        hidden += revealHidden(after[field]).count;
        // Compared as written, and only then spelled out: spelled out first, a hidden character and its own code point written as
        // text would read as the same line.
        changes.push({
            field,
            lines: diffLines(before[field], after[field]).map((line) => {
                return { ...line, text: revealHidden(line.text).text };
            }),
        });
    }

    return { changes, hidden };
};

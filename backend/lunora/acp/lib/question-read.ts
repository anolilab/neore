import type { Infer } from "lunorash/server";

import { vHostQuestion } from "../validators";

export type SavedHostQuestion = Infer<typeof vHostQuestion>;

/** The form questions a reply kept (`question-record.ts#savedQuestionsOf`), or undefined. The column is opaque JSON: the shape is checked on the way out too. */
export const readHostQuestions = (providerMetadata: unknown): SavedHostQuestion[] | undefined => {
    const stored = (providerMetadata as { neore?: { hostQuestions?: unknown } } | null | undefined)?.neore?.hostQuestions;

    if (!Array.isArray(stored)) {
        return undefined;
    }

    const kept = stored.filter((entry) => vHostQuestion.safeParse(entry).ok) as SavedHostQuestion[];

    return kept.length > 0 ? kept : undefined;
};

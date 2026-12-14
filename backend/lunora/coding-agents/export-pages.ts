/**
 * One page of `collectCodingAgentRunsForExport`: the runs, and where the next page starts (`null` when this was the last).
 * A run can carry a whole log and diff, so a page is small, and each page is its own workflow step.
 */
interface CodingAgentRunsPage {
    cursor?: string | null;
    runs?: unknown[];
}

/**
 * Walks every page of a user's coding-agent runs for the export workflow, so no run (and no unanswered setup approval on
 * one) is left out however many there are. `readPage` runs one page as its own step, given the cursor and the page number
 * for the step's name. A result that is a plain array is what the step recorded before paging existed: the only page.
 */
export const collectAllCodingAgentRuns = async (readPage: (cursor: string | null, page: number) => Promise<unknown>): Promise<unknown[]> => {
    const runs: unknown[] = [];
    let cursor: string | null = null;

    for (let page = 0; ; page += 1) {
        const result = await readPage(cursor, page);

        if (Array.isArray(result)) {
            return [...runs, ...result];
        }

        const current = result as CodingAgentRunsPage;

        runs.push(...(current.runs ?? []));

        if (!current.cursor) {
            return runs;
        }

        cursor = current.cursor;
    }
};

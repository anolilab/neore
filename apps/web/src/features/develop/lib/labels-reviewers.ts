/** The labels and reviewers of a pull request, as the page shows them or as a person has them in the dialog. */
export interface LabelsAndReviewers {
    labels: string[];
    reviewers: string[];
}

/** The names of `left` that `right` does not hold. No host tells names apart by their case. */
const without = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): string[] => {
    const held = new Set(right.map((name) => name.toLowerCase()));

    return left.filter((name) => !held.has(name.toLowerCase()));
};

/** What to add and to take away to get from one to the other: names nobody touched are not sent, so a change made meanwhile stays. */
export const changeBetween = (from: LabelsAndReviewers, to: LabelsAndReviewers) => {
    return {
        addLabels: without(to.labels, from.labels),
        addReviewers: without(to.reviewers, from.reviewers),
        removeLabels: without(from.labels, to.labels),
        removeReviewers: without(from.reviewers, to.reviewers),
    };
};

export type LabelsAndReviewersChange = ReturnType<typeof changeBetween>;

export const isEmptyChange = (change: LabelsAndReviewersChange): boolean => Object.values(change).every((names) => names.length === 0);

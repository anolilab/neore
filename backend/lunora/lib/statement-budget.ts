/** What is left of a call's budget, in the unit the caller counts (a Worker invocation may send 50 `.global()` statements on the Free plan). */
export interface StatementBudget {
    left: number;
}

/** Takes one unit from the budget and says whether there was one to take. */
export const spend = (budget: StatementBudget): boolean => {
    if (budget.left <= 0) {
        return false;
    }

    budget.left -= 1;

    return true;
};

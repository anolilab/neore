/** What is left of a call's budget (of `.global()` statements, or of whatever unit the caller counts in: a Worker invocation may send 50 on the Free plan); `spend` takes one. */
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

/**
 * What merging a pull request of a stack lands, and whether the stack is still what a person confirmed. Pure, shared by the Develop merge
 * panel's action and the agent's merge tool, and exported to web (the panel words a refusal by its code).
 *
 * Merging one pull request of a stack lands it and every open pull request below it. A person confirms that list (each pull request with
 * its head commit) and the stack's base branch and commit; the host's call pins only the top head, so the stack is read again right before
 * the call and the merge is refused unless the list, its order, every head and the base are still the ones confirmed.
 */
import type { ConfirmedStack, PullRequestStack, StackMember } from "./types";

/** Pull requests one stack merge may land: each is read again afterwards to record its merge. */
export const STACK_MERGE_MAX = 20;

/** Why a pull request of a stack cannot be merged now, whatever was confirmed. */
export type StackPlanProblem = "closed_below" | "draft" | "not_member" | "not_open" | "too_many";

/** Why a confirmed stack merge is refused: the stack is no longer what the person confirmed, or cannot be merged now. */
export type StackChange = StackPlanProblem | "base_moved" | "head_moved" | "membership" | "not_stacked";

/**
 * The pull requests a merge of `number` lands, from the bottom up: the open ones below it, then itself. Merged ones below have landed
 * already. A draft among them, a closed one below (it would not land, and what is above it was built on it), a pull request that is not
 * open or not in the stack, or more than `STACK_MERGE_MAX`, refuses the merge.
 */
export const stackLanding = (
    stack: PullRequestStack,
    number: number,
): { landing: StackMember[]; status: "ok" } | { problem: StackPlanProblem; status: "refused" } => {
    const index = stack.members.findIndex((member) => member.number === number);
    const own = stack.members[index];

    if (own === undefined) {
        return { problem: "not_member", status: "refused" };
    }

    if (own.state !== "open") {
        return { problem: "not_open", status: "refused" };
    }

    const below = stack.members.slice(0, index + 1);

    if (below.some((member) => member.state === "closed")) {
        return { problem: "closed_below", status: "refused" };
    }

    const landing = below.filter((member) => member.state === "open");

    if (landing.some((member) => member.draft)) {
        return { problem: "draft", status: "refused" };
    }

    if (landing.length > STACK_MERGE_MAX) {
        return { problem: "too_many", status: "refused" };
    }

    return { landing, status: "ok" };
};

/**
 * Whether the stack read now is still the one the person confirmed for merging `number`: `undefined` when it is, else why not. The same
 * stack, the same base branch AND commit, exactly the same pull requests landing in the same order, each at the head confirmed for it.
 */
export const stackChange = (current: PullRequestStack | null, number: number, confirmed: ConfirmedStack): StackChange | undefined => {
    if (current === null) {
        return "not_stacked";
    }

    if (current.number !== confirmed.stackNumber) {
        return "membership";
    }

    if (current.baseBranch !== confirmed.baseBranch || current.baseSha !== confirmed.baseSha || confirmed.baseSha === "") {
        return "base_moved";
    }

    const plan = stackLanding(current, number);

    if (plan.status === "refused") {
        return plan.problem;
    }

    const { landing } = plan;

    if (landing.length !== confirmed.pullRequests.length || landing.some((member, index) => member.number !== confirmed.pullRequests[index]?.number)) {
        return "membership";
    }

    if (landing.some((member, index) => member.headSha !== confirmed.pullRequests[index]?.headSha)) {
        return "head_moved";
    }

    return undefined;
};

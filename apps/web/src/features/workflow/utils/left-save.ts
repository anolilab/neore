import type { WorkflowContent } from "../types";

const ignore = (): void => {};

/** What the page holds that is not on the server: a save of a workflow that was left, tried again until it gets there. */
export class LeftSave {
    isCancelled = false;

    /** Ends when the request of this save that is out, or the save of the workflow before it, is over: a later save of the same workflow waits for it. */
    outstanding: Promise<void> = Promise.resolve();

    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(readonly content: WorkflowContent) {}

    /** A request of this save is out: it is what `outstanding` waits for, whatever it ends in. */
    waitFor(request: Promise<unknown>): void {
        this.outstanding = request.then(ignore).catch(ignore);
    }

    cancel(): void {
        this.isCancelled = true;
        clearTimeout(this.timer);
    }

    retryIn(wait: number, again: () => void): void {
        this.timer = setTimeout(again, wait);
    }
}

const leftSaves = new Map<string, LeftSave>();

/** A workflow was left with this save still to make. */
export const keepLeft = (projectId: string, left: LeftSave): void => {
    leftSaves.set(projectId, left);
};

/** The save of this workflow is over, or can never be made. Only the save that is kept under it ends it. */
export const dropLeft = (projectId: string, left?: LeftSave): void => {
    if (left === undefined || leftSaves.get(projectId) === left) {
        leftSaves.delete(projectId);
    }
};

/**
 * The unsaved canvas of a workflow that was left and is opened again: it is taken back, and its own retries stop. A request that is already out
 * cannot be called back, so the one who takes it back waits for `outstanding` before it sends anything.
 */
export const takeBackLeft = (projectId: string): LeftSave | undefined => {
    const left = leftSaves.get(projectId);

    if (left === undefined) {
        return undefined;
    }

    left.cancel();
    leftSaves.delete(projectId);

    return left;
};

/** For tests: nothing of one test's workflows is kept for the next. */
export const forgetLefts = (): void => {
    for (const left of leftSaves.values()) {
        left.cancel();
    }

    leftSaves.clear();
};

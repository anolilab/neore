import type { Base, Conflict, SyncGraph } from "./graph-sync";

/** What an engine holds when its workflow is left with changes that have not all gone through. */
export interface LeftState {
    base: Base;
    graph: SyncGraph;
    held: Map<string, Conflict>;
}

/** An engine that goes on saving a workflow after the page left it. */
export interface LeftEngine {
    /** Stops it and hands over everything it holds. */
    abandon: () => LeftState | undefined;
}

const lefts = new Map<string, LeftEngine>();

/** A workflow was left with this engine still saving it. */
export const keepLeft = (projectId: string, engine: LeftEngine): void => {
    lefts.set(projectId, engine);
};

/** Everything of this workflow is saved, or can never be. Only the engine that is kept under it ends it. */
export const dropLeft = (projectId: string, engine: LeftEngine): void => {
    if (lefts.get(projectId) === engine) {
        lefts.delete(projectId);
    }
};

/** The workflow is open again: what was left is taken back, and the engine that held it stops, so its old changes cannot arrive after newer work. */
export const takeBackLeft = (projectId: string): LeftState | undefined => {
    const engine = lefts.get(projectId);

    lefts.delete(projectId);

    return engine?.abandon();
};

/** For tests: nothing of one test's workflows is kept for the next. */
export const forgetLefts = (): void => {
    for (const engine of lefts.values()) {
        engine.abandon();
    }

    lefts.clear();
};

/** For tests: nothing of one test's workflows is kept for the next. */
export const forgetLefts = (): void => {
    for (const left of leftSaves.values()) {
        left.cancel();
    }

    leftSaves.clear();
};

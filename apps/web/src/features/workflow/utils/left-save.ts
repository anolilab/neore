import type { Base, Conflict, Sent, SyncGraph } from "./graph-sync";

/** What an engine holds when its workflow is left with changes that have not all gone through. */
export interface LeftState {
    base: Base;
    graph: SyncGraph;
    held: Map<string, Conflict>;
    /** Saves that went out and whose answer never came: the server may have them. */
    unanswered: Sent[];
}

/** An engine that goes on saving a workflow after the page left it. */
export interface LeftEngine {
    /** Stops it and hands over everything it holds. */
    abandon: () => LeftState | undefined;
}

const keyOf = (userId: string | undefined, projectId: string): string => `${userId ?? ""}\u0000${projectId}`;

/** What one page keeps of the workflows it left, per account and workflow: one account's changes are never taken back by another. */
export class Lefts {
    private readonly engines = new Map<string, LeftEngine>();

    /** A workflow was left with this engine still saving it. */
    keep(userId: string | undefined, projectId: string, engine: LeftEngine): void {
        this.engines.set(keyOf(userId, projectId), engine);
    }

    /** Everything of this workflow is saved, or can never be. Only the engine that is kept under it ends it. */
    drop(userId: string | undefined, projectId: string, engine: LeftEngine): void {
        if (this.engines.get(keyOf(userId, projectId)) === engine) {
            this.engines.delete(keyOf(userId, projectId));
        }
    }

    /** The workflow is open again: what was left is taken back, and the engine that held it stops, so its old changes cannot arrive after newer work. */
    takeBack(userId: string | undefined, projectId: string): LeftState | undefined {
        const key = keyOf(userId, projectId);
        const engine = this.engines.get(key);

        this.engines.delete(key);

        return engine?.abandon();
    }

    /** For tests: nothing of one test's workflows is kept for the next. */
    forget(): void {
        for (const engine of this.engines.values()) {
            engine.abandon();
        }

        this.engines.clear();
    }
}

/** The page's own: one JavaScript realm is one page. */
export const pageLefts = new Lefts();

export const forgetLefts = (): void => {
    pageLefts.forget();
};

import type { UIMessage } from "@neore/backend/agent/ui-messages";
import { useSyncExternalStore } from "react";

import { isThreadRefusal } from "../../offline/message-read";

/** The files a coding agent's reply changed, and its patch or the row that holds it. */
export type AgentChanges = NonNullable<UIMessage["hostChanges"]>;

/** The diff on screen: one file of one reply. */
export interface OpenedDiff {
    changes: AgentChanges;
    /** The reply, as the chat shows it: a comment on its diff belongs to it. */
    messageId: string;
    path: string;
    threadId: string;
}

/**
 * What became of asking for a patch. `none`: the reply keeps none. `refused`: the chat or the reply is not to be read any more.
 * `unsupported`: the server does not know the question yet.
 */
export type PatchState = { kind: "failed" | "loading" | "none" | "refused" | "unsupported" } | { kind: "patch"; patch: string };

interface Snapshot {
    opened: OpenedDiff | undefined;
    patches: ReadonlyMap<string, { state: PatchState; threadId: string }>;
}

/** Asking again changes nothing. */
const SETTLED: ReadonlySet<PatchState["kind"]> = new Set(["loading", "none", "patch"]);

const EMPTY: Snapshot = { opened: undefined, patches: new Map() };

const failureOf = (error: unknown): PatchState => {
    if ((error as { code?: unknown } | null)?.code === "FUNCTION_NOT_FOUND") {
        return { kind: "unsupported" };
    }

    return { kind: isThreadRefusal(error) ? "refused" : "failed" };
};

/**
 * The patches of the open chat and the diff on screen. In memory only: they hold the person's own files. They go when the chat is left or
 * refused (`forget`) and at sign-out (`clear`), and an answer that lands after that is dropped. The path of the file stays here too, never
 * in a route, which a crash report could name.
 */
export const createAgentPatches = (fetchPatch: (threadId: string, rowId: string) => Promise<string | undefined>) => {
    let snapshot = EMPTY;
    const listeners = new Set<() => void>();
    const write = (next: Snapshot): void => {
        snapshot = next;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        clear: (): void => write(EMPTY),
        forget: (threadId: string): void => {
            write({
                opened: snapshot.opened?.threadId === threadId ? undefined : snapshot.opened,
                patches: new Map([...snapshot.patches].filter(([, entry]) => entry.threadId !== threadId)),
            });
        },
        get: (): Snapshot => snapshot,

        /** Asks for the patch of a row, unless it is here or on its way. Resolves to what became of it, `undefined` when nothing was asked or the answer came too late. */
        load: async (threadId: string, rowId: string): Promise<PatchState["kind"] | undefined> => {
            const known = snapshot.patches.get(rowId)?.state.kind;

            if (known !== undefined && SETTLED.has(known)) {
                return undefined;
            }

            const asked = { state: { kind: "loading" } as PatchState, threadId };

            write({ ...snapshot, patches: new Map(snapshot.patches).set(rowId, asked) });

            let state: PatchState;

            try {
                const patch = await fetchPatch(threadId, rowId);

                state = patch === undefined ? { kind: "none" } : { kind: "patch", patch };
            } catch (error) {
                state = failureOf(error);
            }

            if (snapshot.patches.get(rowId) !== asked) {
                return undefined;
            }

            // A chat that is refused may be locked by now: none of its other patches is shown again without asking.
            const kept = [...snapshot.patches].filter(([, entry]) => state.kind !== "refused" || entry.threadId !== threadId);

            write({ ...snapshot, patches: new Map(kept).set(rowId, { state, threadId }) });

            return state.kind;
        },
        open: (opened: OpenedDiff): void => write({ ...snapshot, opened }),
        subscribe: (listener: () => void) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};

export type AgentPatches = ReturnType<typeof createAgentPatches>;

export const useAgentPatches = (patches: AgentPatches): Snapshot => useSyncExternalStore(patches.subscribe, patches.get);

/** What there is to show for a reply's changes. An older server still sends the patch with the message: then nothing is asked for. */
export const patchStateOf = (changes: AgentChanges, patches: Snapshot["patches"]): PatchState | { kind: "tooLarge" } => {
    if (typeof changes.patch === "string") {
        return { kind: "patch", patch: changes.patch };
    }

    if (changes.patch !== undefined) {
        return { kind: "tooLarge" };
    }

    return changes.patchRowId === undefined ? { kind: "none" } : patches.get(changes.patchRowId)?.state ?? { kind: "loading" };
};

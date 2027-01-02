import { useMemo } from "react";

import type { ConflictRow } from "../components/collab/workflow-conflict-notice";
import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";

const SEPARATOR = "\u{0}";

const labelOf = (node: { data?: unknown } | undefined | null): string | undefined => {
    const { label } = (node?.data ?? {}) as { label?: unknown };

    return typeof label === "string" && label !== "" ? label : undefined;
};

/** The steps waiting for the person's choice, named as they are on the canvas. */
export const useWorkflowConflicts = (): ConflictRow[] => {
    const conflicts = useSyncStore((state) => state.status.conflicts);
    // Only the names of those steps are read from the canvas, as one text: the page is not drawn again for every move of any other step.
    const names = useWorkflowStore((state) =>
        conflicts.length === 0 ? "" : conflicts.map((conflict) => labelOf(state.nodes.find((node) => node.id === conflict.id)) ?? "").join(SEPARATOR),
    );

    return useMemo(() => {
        const mine = names.split(SEPARATOR);

        return conflicts.map((conflict, index) => {
            return {
                id: conflict.id,
                kind: conflict.kind,
                label: mine[index] || labelOf(conflict.theirs) || conflict.id,
                theirsRemoved: conflict.theirs === null,
            };
        });
    }, [conflicts, names]);
};

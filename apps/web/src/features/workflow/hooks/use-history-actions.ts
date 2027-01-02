import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useMemo } from "react";

import { showInfo } from "@/lib/toast";

import type { NavigationOutcome } from "../stores/history-store";
import { redoWorkflow, restoreWorkflowEntry, undoWorkflow } from "../stores/history-store";

/**
 * Undo, redo and a jump in the list, each saying so when it left something as it is because somebody else changed it since: the step an undo
 * takes back is the person's own change, and not another tab's.
 */
export const useHistoryActions = () => {
    const { t } = useLingui();

    return useMemo(() => {
        const told = (outcome: NavigationOutcome): NavigationOutcome => {
            const count = outcome.skipped.length;

            if (count > 0) {
                showInfo(
                    t({
                        message: plural(count, {
                            one: "# step or wire was left as it is, because somebody else changed it since.",
                            other: "# steps or wires were left as they are, because somebody else changed them since.",
                        }),
                    }),
                );
            }

            return outcome;
        };

        return {
            redo: () => told(redoWorkflow()),
            restore: (id: string) => told(restoreWorkflowEntry(id)),
            undo: () => told(undoWorkflow()),
        };
    }, [t]);
};

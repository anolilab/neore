import { useWorkflowStore } from "../stores/workflow-store";

/**
 * Runs work that takes a while and ends in the canvas (a generated workflow, an imported file), and says whether the canvas still holds the
 * workflow it began on: one opened meanwhile must not receive the result, and would save it.
 */
export const onSameWorkflow = async <T>(work: () => Promise<T>): Promise<{ isSame: boolean; result: T }> => {
    const began = useWorkflowStore.getState().projectId;
    const result = await work();

    return { isSame: useWorkflowStore.getState().projectId === began, result };
};

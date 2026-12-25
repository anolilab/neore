import { useWorkflowStore } from "../stores/workflow-store";
import type { UpstreamStep } from "../utils/upstream-steps";
import { upstreamStepsOf } from "../utils/upstream-steps";

/** The steps before `nodeId`. Selected as text, so moving or editing an unrelated step does not draw the caller again. */
const useUpstreamSteps = (nodeId: string): UpstreamStep[] =>
    JSON.parse(useWorkflowStore((state) => JSON.stringify(upstreamStepsOf(state.nodes, state.edges, nodeId)))) as UpstreamStep[];

export default useUpstreamSteps;

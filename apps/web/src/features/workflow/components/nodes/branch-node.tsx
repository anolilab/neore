import { Trans, useLingui } from "@lingui/react/macro";
import type { BranchPredicate } from "@neore/backend/workflow/predicates";
import { branchRuleOf, INPUT_REFERENCE } from "@neore/backend/workflow/predicates";
import { GitBranchIcon } from "@phosphor-icons/react";
import { Label } from "@ui/components/label";
import type { Node, NodeProps } from "@xyflow/react";
import { memo } from "react";

import useUpstreamSteps from "../../hooks/use-upstream-steps";
import { useWorkflowStore } from "../../stores/workflow-store";
import type { BranchNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import BaseNode from "./base-node";
import PredicateFields from "./predicate-fields";

const BranchNodeComponent = (props: NodeProps<Node<BranchNodeData>>) => {
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const config = NODE_CONFIGS.branch;
    const { t } = useLingui();
    // The default branches are stored with English labels; show them translated.
    const branchLabel = (branch: { id: string; label: string }) => {
        if (branch.id === "true" && branch.label === "True") return t`True`;

        if (branch.id === "false" && branch.label === "False") return t`False`;

        return branch.label;
    };

    const steps = useUpstreamSteps(id);

    // The first branch has the rule and the last one is the else branch. A rule written as code is shown converted when it can be.
    const { predicate, unsupported } = data.branches?.length ? branchRuleOf(data, 0) : {};

    const handlePredicateChange = (next: BranchPredicate) => {
        updateNode(id, {
            branches: data.branches.map((branch, index) => (index === 0 ? { ...branch, condition: undefined, predicate: next } : branch)),
            condition: undefined,
        });
    };

    return (
        <BaseNode
            {...props}
            color={config.color}
            icon={<GitBranchIcon className="size-4" />}
            inputs={config.handles.inputs}
            outputs={data.branches?.length ?? 2}
        >
            <div className="space-y-3">
                <fieldset className="space-y-1.5">
                    <legend className="text-muted-foreground text-xs">
                        <Trans>Take the first branch when</Trans>
                    </legend>
                    {unsupported !== undefined && (
                        <p className="text-destructive text-xs" role="alert">
                            <Trans>
                                This condition was written as code, which no longer runs: <code className="break-all">{unsupported}</code> Choose a rule
                                instead.
                            </Trans>
                        </p>
                    )}
                    <PredicateFields onChange={handlePredicateChange} predicate={predicate ?? { left: INPUT_REFERENCE, op: "exists" }} steps={steps} />
                </fieldset>

                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs">
                        <Trans>Branches</Trans>
                    </Label>
                    <div className="space-y-1">
                        {data.branches?.map((branch, index) => {
                            const outputNumber = index + 1;
                            const label = branchLabel(branch);

                            return (
                                <div className="flex items-center gap-2 text-xs" key={branch.id}>
                                    <div
                                        className="h-2 w-2 rounded-full"
                                        style={{
                                            backgroundColor: index === 0 ? "#22c55e" : "#ef4444",
                                        }}
                                    />
                                    <span className="text-muted-foreground">
                                        <Trans>
                                            Output {outputNumber}: {label}
                                        </Trans>
                                    </span>
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>
        </BaseNode>
    );
};

const BranchNode = memo(BranchNodeComponent);

export default BranchNode;

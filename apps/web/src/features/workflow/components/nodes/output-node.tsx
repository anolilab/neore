import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { MonitorIcon } from "@phosphor-icons/react";
import { Label } from "@ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui/components/select";
import type { Node, NodeProps } from "@xyflow/react";
import { memo, useId } from "react";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { OutputNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import { imageUrlOfOutput } from "../../utils/video-frame";
import BaseNode from "./base-node";
import ResultTypeSection from "./result-type-section";

const OUTPUT_TYPES = [
    { label: msg`Text`, value: "text" },
    { label: msg`Markdown`, value: "markdown" },
    { label: msg`JSON`, value: "json" },
    { label: msg`Image`, value: "image" },
] as const satisfies ReadonlyArray<{ label: MessageDescriptor; value: OutputNodeData["outputType"] }>;

const OutputNodeComponent = (props: NodeProps<Node<OutputNodeData>>) => {
    const selectId = useId();
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const execution = useWorkflowStore((state) => state.execution);
    const config = NODE_CONFIGS.output;
    const { i18n, t } = useLingui();

    const nodeState = execution.nodeStates[id];
    const output = nodeState?.output;

    const handleOutputTypeChange = (outputType: string | null) => {
        if (outputType === null) {
            return;
        }

        updateNode(id, { outputType: outputType as OutputNodeData["outputType"] });
    };

    const renderOutput = () => {
        if (!output) {
            return (
                <p className="text-muted-foreground text-xs italic">
                    <Trans>No output yet. Run the workflow to see results.</Trans>
                </p>
            );
        }

        switch (data.outputType) {
            case "image": {
                const imageUrl = imageUrlOfOutput(output);

                return imageUrl ? (
                    <img alt={t`Output`} className="max-h-[150px] w-full rounded object-contain" src={imageUrl} />
                ) : (
                    <p className="text-muted-foreground text-xs">
                        <Trans>Invalid image output</Trans>
                    </p>
                );
            }
            case "json": {
                return <pre className="bg-muted max-h-[150px] overflow-auto rounded p-2 text-xs">{JSON.stringify(output, null, 2)}</pre>;
            }
            default: {
                return (
                    <div className="max-h-[150px] overflow-auto text-sm whitespace-pre-wrap">
                        {typeof output === "string" ? output : JSON.stringify(output, null, 2)}
                    </div>
                );
            }
        }
    };

    return (
        <BaseNode
            {...props}
            color={config.color}
            icon={<MonitorIcon className="size-4" />}
            inputs={config.handles.inputs}
            outputs={0} // Output node has no outputs
        >
            <div className="space-y-3">
                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs" htmlFor={selectId}>
                        <Trans>Output Type</Trans>
                    </Label>
                    <Select
                        items={OUTPUT_TYPES.map((option) => {
                            return { label: i18n._(option.label), value: option.value };
                        })}
                        onValueChange={handleOutputTypeChange}
                        value={data.outputType}
                    >
                        <SelectTrigger className="nodrag h-8 text-sm" id={selectId}>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {OUTPUT_TYPES.map((type) => (
                                <SelectItem key={type.value} value={type.value}>
                                    {i18n._(type.label)}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>

                <ResultTypeSection
                    hint={<Trans>The run fails when its result does not have these fields.</Trans>}
                    onChange={(schema) => {
                        updateNode(id, { schema });
                    }}
                    schema={data.schema}
                />

                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs">
                        <Trans>Result</Trans>
                    </Label>
                    <div className="bg-muted/50 min-h-[60px] rounded-md p-2">{renderOutput()}</div>
                </div>
            </div>
        </BaseNode>
    );
};

const OutputNode = memo(OutputNodeComponent);

export default OutputNode;

import { Trans } from "@lingui/react/macro";
import { ListChecksIcon } from "@phosphor-icons/react";
import type { Node, NodeProps } from "@xyflow/react";
import { memo } from "react";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { InputNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import BaseNode from "./base-node";
import SchemaEditor from "./schema-editor";

const InputNodeComponent = (props: NodeProps<Node<InputNodeData>>) => {
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const config = NODE_CONFIGS.input;

    return (
        <BaseNode {...props} color={config.color} icon={<ListChecksIcon className="size-4" />} inputs={config.handles.inputs} outputs={config.handles.outputs}>
            <div className="space-y-2">
                <p className="text-muted-foreground text-xs">
                    <Trans>What a run is started with. Every later step can use these fields.</Trans>
                </p>
                <SchemaEditor
                    onChange={(schema) => {
                        updateNode(id, { schema });
                    }}
                    schema={data.schema}
                />
            </div>
        </BaseNode>
    );
};

const InputNode = memo(InputNodeComponent);

export default InputNode;

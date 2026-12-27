import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentStepTool } from "@neore/backend/workflow/agent-step-shape";
import { AGENT_STEP_TOOLS, toolsOfStep } from "@neore/backend/workflow/agent-step-shape";
import { RobotIcon } from "@phosphor-icons/react";
import { Checkbox } from "@ui/components/checkbox";
import { Label } from "@ui/components/label";
import { Switch } from "@ui/components/switch";
import type { Node, NodeProps } from "@xyflow/react";
import { memo } from "react";

import { ModelPicker } from "@/components/model-picker";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { AgentNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import BaseNode from "./base-node";
import PlaceholderField from "./placeholder-field";
import PoolSelect from "./pool-select";
import ResultTypeSection from "./result-type-section";

const AgentNodeComponent = (props: NodeProps<Node<AgentNodeData>>) => {
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const config = NODE_CONFIGS.agent;
    const { t } = useLingui();
    const tools = toolsOfStep(data.tools);
    const toolLabels: Record<AgentStepTool, string> = {
        academicSearch: t`Search papers`,
        codeSearch: t`Search code examples`,
        dateTime: t`Date and time`,
        githubSearch: t`Search GitHub`,
        knowledgeSearch: t`Search your knowledge base`,
        retrieve: t`Read web pages`,
        webSearch: t`Search the web`,
    };

    return (
        <BaseNode {...props} color={config.color} icon={<RobotIcon className="size-4" />} inputs={config.handles.inputs} outputs={config.handles.outputs}>
            <div className="space-y-3">
                <PlaceholderField
                    label={<Trans>Instructions</Trans>}
                    nodeId={id}
                    onChange={(prompt) => {
                        updateNode(id, { prompt });
                    }}
                    placeholder={t`What the agent should do…`}
                    value={data.prompt ?? ""}
                />
                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs">
                        <Trans>Model</Trans>
                    </Label>
                    <div className="nodrag">
                        <ModelPicker
                            footer={null}
                            initialModelId={data.model}
                            onSelect={(model) => {
                                updateNode(id, { model });
                            }}
                        />
                    </div>
                </div>
                <fieldset className="space-y-1.5">
                    <legend className="text-muted-foreground text-xs">
                        <Trans>Tools it may use</Trans>
                    </legend>
                    {AGENT_STEP_TOOLS.map((tool) => (
                        // eslint-disable-next-line jsx-a11y/label-has-associated-control -- the checkbox is inside
                        <label className="nodrag flex items-center gap-2 text-xs" key={tool}>
                            <Checkbox
                                checked={tools.includes(tool)}
                                onCheckedChange={(on) => {
                                    updateNode(id, { tools: on ? [...tools, tool] : tools.filter((other) => other !== tool) });
                                }}
                            />
                            {toolLabels[tool]}
                        </label>
                    ))}
                    {/* eslint-disable-next-line jsx-a11y/label-has-associated-control -- the switch is inside */}
                    <label className="nodrag flex items-center justify-between gap-2 text-xs">
                        <Trans>Also read from connected apps</Trans>
                        <Switch
                            checked={data.connectors === true}
                            onCheckedChange={(connectors) => {
                                updateNode(id, { connectors });
                            }}
                        />
                    </label>
                    <p className="text-muted-foreground text-xs">
                        <Trans>Nobody is there to approve anything, so an agent step can only read.</Trans>
                    </p>
                </fieldset>
                <ResultTypeSection
                    hint={<Trans>The agent must answer with these fields.</Trans>}
                    onChange={(outputSchema) => {
                        updateNode(id, { outputSchema });
                    }}
                    schema={data.outputSchema}
                />
                <PoolSelect
                    onChange={(pool) => {
                        updateNode(id, { pool });
                    }}
                    pool={data.pool}
                />
            </div>
        </BaseNode>
    );
};

const AgentNode = memo(AgentNodeComponent);

export default AgentNode;

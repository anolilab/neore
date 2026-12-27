import { Trans, useLingui } from "@lingui/react/macro";
import { DEFAULT_ANSWER_HOURS, MAX_ANSWER_HOURS } from "@neore/backend/workflow/wait-shape";
import { ChatCircleDotsIcon } from "@phosphor-icons/react";
import { Input } from "@ui/components/input";
import { Label } from "@ui/components/label";
import { Switch } from "@ui/components/switch";
import { Textarea } from "@ui/components/textarea";
import type { Node, NodeProps } from "@xyflow/react";
import { memo } from "react";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { AskNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import BaseNode from "./base-node";
import CompactSelect from "./compact-select";
import PlaceholderField from "./placeholder-field";

const AskNodeComponent = (props: NodeProps<Node<AskNodeData>>) => {
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const config = NODE_CONFIGS.ask;
    const { t } = useLingui();
    const choices = data.choices ?? [];

    return (
        <BaseNode
            {...props}
            color={config.color}
            icon={<ChatCircleDotsIcon className="size-4" />}
            inputs={config.handles.inputs}
            outputs={config.handles.outputs}
        >
            <div className="space-y-3">
                <PlaceholderField
                    label={<Trans>Question for you</Trans>}
                    nodeId={id}
                    onChange={(question) => {
                        updateNode(id, { question });
                    }}
                    placeholder={t`Should this be sent?`}
                    rows={3}
                    value={data.question ?? ""}
                />
                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs" htmlFor={`${id}-choices`}>
                        <Trans>Answers to choose from, one per line (optional)</Trans>
                    </Label>
                    <Textarea
                        className="nodrag nowheel text-sm"
                        id={`${id}-choices`}
                        onChange={(event) => {
                            updateNode(id, { choices: event.target.value === "" ? [] : event.target.value.split("\n") });
                        }}
                        rows={2}
                        value={choices.join("\n")}
                    />
                </div>
                {choices.length > 0 && (
                    // eslint-disable-next-line jsx-a11y/label-has-associated-control -- the switch is inside
                    <label className="nodrag flex items-center justify-between gap-2 text-xs">
                        <Trans>Allow a typed answer too</Trans>
                        <Switch
                            checked={data.allowText === true}
                            onCheckedChange={(allowText) => {
                                updateNode(id, { allowText });
                            }}
                        />
                    </label>
                )}
                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs" htmlFor={`${id}-hours`}>
                        <Trans>Hours to wait for an answer</Trans>
                    </Label>
                    <Input
                        className="nodrag h-8 text-sm"
                        id={`${id}-hours`}
                        max={MAX_ANSWER_HOURS}
                        min={1}
                        onChange={(event) => {
                            updateNode(id, { timeoutHours: event.target.value === "" ? undefined : Number(event.target.value) });
                        }}
                        placeholder={String(DEFAULT_ANSWER_HOURS)}
                        type="number"
                        value={data.timeoutHours ?? ""}
                    />
                </div>
                <CompactSelect
                    items={[
                        { label: t`No answer: fail the run`, value: "fail" },
                        { label: t`No answer: go on without one`, value: "continue" },
                    ]}
                    label={t`When nobody answers in time`}
                    onSelect={(onTimeout) => {
                        updateNode(id, { onTimeout });
                    }}
                    value={data.onTimeout ?? "fail"}
                />
            </div>
        </BaseNode>
    );
};

const AskNode = memo(AskNodeComponent);

export default AskNode;

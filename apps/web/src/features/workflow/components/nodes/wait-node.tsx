import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_WAIT_MINUTES } from "@neore/backend/workflow/wait-shape";
import { HourglassIcon } from "@phosphor-icons/react";
import { Input } from "@ui/components/input";
import { Label } from "@ui/components/label";
import type { Node, NodeProps } from "@xyflow/react";
import { memo, useState } from "react";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { WaitNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import BaseNode from "./base-node";
import CompactSelect from "./compact-select";

const UNIT_MINUTES = { days: 1440, hours: 60, minutes: 1 } as const;

type Unit = keyof typeof UNIT_MINUTES;

/** The largest unit the duration is a whole number of. */
const unitOf = (minutes: number): Unit => (["days", "hours"] as const).find((unit) => minutes % UNIT_MINUTES[unit] === 0) ?? "minutes";

const pad = (value: number): string => String(value).padStart(2, "0");

/** A stored moment as the local time a `datetime-local` field takes. */
const toLocalField = (until: string | undefined): string => {
    const date = new Date(until ?? "");

    return Number.isNaN(date.getTime())
        ? ""
        : `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const WaitNodeComponent = (props: NodeProps<Node<WaitNodeData>>) => {
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const config = NODE_CONFIGS.wait;
    const { t } = useLingui();
    const minutes = data.minutes ?? 60;
    const [unit, setUnit] = useState<Unit>(() => unitOf(minutes));

    return (
        <BaseNode {...props} color={config.color} icon={<HourglassIcon className="size-4" />} inputs={config.handles.inputs} outputs={config.handles.outputs}>
            <div className="space-y-3">
                <CompactSelect
                    items={[
                        { label: t`For a while`, value: "duration" },
                        { label: t`Until a date`, value: "until" },
                    ]}
                    label={t`How long to wait`}
                    onSelect={(mode) => {
                        updateNode(id, { mode });
                    }}
                    value={data.mode ?? "duration"}
                />
                {data.mode === "until" ? (
                    <div className="space-y-1.5">
                        <Label className="text-muted-foreground text-xs" htmlFor={`${id}-until`}>
                            <Trans>Date and time</Trans>
                        </Label>
                        <Input
                            className="nodrag h-8 text-sm"
                            id={`${id}-until`}
                            onChange={(event) => {
                                const date = new Date(event.target.value);

                                updateNode(id, { until: Number.isNaN(date.getTime()) ? undefined : date.toISOString() });
                            }}
                            type="datetime-local"
                            value={toLocalField(data.until)}
                        />
                    </div>
                ) : (
                    <div className="grid grid-cols-2 gap-1.5">
                        <Input
                            aria-label={t`Time to wait`}
                            className="nodrag h-8 text-sm"
                            max={MAX_WAIT_MINUTES / UNIT_MINUTES[unit]}
                            min={1}
                            onChange={(event) => {
                                updateNode(id, { minutes: Number(event.target.value) * UNIT_MINUTES[unit] });
                            }}
                            type="number"
                            value={minutes / UNIT_MINUTES[unit]}
                        />
                        <CompactSelect
                            items={[
                                { label: t`minutes`, value: "minutes" },
                                { label: t`hours`, value: "hours" },
                                { label: t`days`, value: "days" },
                            ]}
                            label={t`Unit`}
                            onSelect={(next) => {
                                setUnit(next);
                                updateNode(id, { minutes: (minutes / UNIT_MINUTES[unit]) * UNIT_MINUTES[next] });
                            }}
                            value={unit}
                        />
                    </div>
                )}
                <p className="text-muted-foreground text-xs">
                    <Trans>At most 30 days. The run goes on by itself afterwards.</Trans>
                </p>
            </div>
        </BaseNode>
    );
};

const WaitNode = memo(WaitNodeComponent);

export default WaitNode;

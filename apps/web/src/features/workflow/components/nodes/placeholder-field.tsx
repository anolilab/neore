import { Trans, useLingui } from "@lingui/react/macro";
import { Label } from "@ui/components/label";
import { Textarea } from "@ui/components/textarea";
import type { ReactNode } from "react";
import { useId, useRef } from "react";

import useUpstreamSteps from "../../hooks/use-upstream-steps";
import CompactSelect from "./compact-select";

const NOTHING = "";
/** A value in the message, because a message reads braces of its own as a placeholder to fill and does not compile. */
const FIELD_EXAMPLE = "{{step.title}}";

/** A text that may hold the results of earlier steps. Picking a step puts its `{{placeholder}}` where the cursor is. */
const PlaceholderField = ({
    label,
    nodeId,
    onChange,
    placeholder,
    rows = 4,
    value,
}: {
    label: ReactNode;
    nodeId: string;
    onChange: (value: string) => void;
    placeholder?: string;
    rows?: number;
    value: string;
}) => {
    const { t } = useLingui();
    const fieldId = useId();
    const fieldRef = useRef<HTMLTextAreaElement>(null);
    const steps = useUpstreamSteps(nodeId);

    const insert = (stepId: string) => {
        const at = fieldRef.current?.selectionStart ?? value.length;

        onChange(`${value.slice(0, at)}{{${stepId}}}${value.slice(at)}`);
    };

    return (
        <div className="space-y-1.5">
            <Label className="text-muted-foreground text-xs" htmlFor={fieldId}>
                {label}
            </Label>
            <Textarea
                className="nodrag nowheel text-sm"
                id={fieldId}
                onChange={(event) => {
                    onChange(event.target.value);
                }}
                placeholder={placeholder}
                ref={fieldRef}
                rows={rows}
                value={value}
            />
            {steps.length > 0 && (
                <CompactSelect
                    items={[
                        { label: t`Insert the result of…`, value: NOTHING },
                        ...steps.map((step) => {
                            return { label: step.label, value: step.id };
                        }),
                    ]}
                    label={t`Insert the result of an earlier step`}
                    onSelect={(stepId) => {
                        if (stepId !== NOTHING) {
                            insert(stepId);
                        }
                    }}
                    value={NOTHING}
                />
            )}
            <p className="text-muted-foreground text-xs">
                <Trans>
                    A field of a result: <code>{FIELD_EXAMPLE}</code>
                </Trans>
            </p>
        </div>
    );
};

export default PlaceholderField;

"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { CalendarBlankIcon, GlobeIcon, LightningIcon } from "@phosphor-icons/react";
import type { FC } from "react";

/** The types a user can create. */
export const SELECTABLE_TRIGGER_TYPES = ["schedule", "webhook", "event"] as const;

export type SelectableTriggerType = (typeof SELECTABLE_TRIGGER_TYPES)[number];

const TRIGGER_TYPE_LABELS: Record<SelectableTriggerType, MessageDescriptor> = {
    event: msg`Event`,
    schedule: msg`Schedule`,
    webhook: msg`Webhook`,
};

interface TriggerTypePickerProps {
    /** Locks the choice: a saved trigger's type cannot be changed. */
    disabled?: boolean;
    onSelect: (type: SelectableTriggerType) => void;
    value: string;
}

const TriggerTypePicker: FC<TriggerTypePickerProps> = ({ disabled = false, onSelect, value }) => {
    const { i18n, t } = useLingui();

    return (
        <div aria-label={t`Trigger type`} className="flex gap-2" role="group">
            {SELECTABLE_TRIGGER_TYPES.map((type) => (
                <button
                    aria-pressed={value === type}
                    className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                        value === type ? "border-primary bg-primary/5 text-primary-text" : "border-border text-muted-foreground hover:border-primary/50"
                    }`}
                    disabled={disabled}
                    key={type}
                    onClick={() => onSelect(type)}
                    type="button"
                >
                    {type === "schedule" && <CalendarBlankIcon aria-hidden="true" className="size-4" />}
                    {type === "webhook" && <GlobeIcon aria-hidden="true" className="size-4" />}
                    {type === "event" && <LightningIcon aria-hidden="true" className="size-4" />}
                    {i18n._(TRIGGER_TYPE_LABELS[type])}
                </button>
            ))}
        </div>
    );
};

export default TriggerTypePicker;

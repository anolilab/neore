"use client";

import { useLingui } from "@lingui/react/macro";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import type { FC } from "react";
import { useId, useState } from "react";

import type { WaitUnit } from "../lib/wait-after-run";
import { WAIT_UNITS, waitMinutes, waitParts } from "../lib/wait-after-run";

interface WaitAfterRunFieldProps {
    error?: string;
    /** `NaN` while the amount is not a number. */
    minutes: number;
    onChange: (minutes: number) => void;
}

/** How long a task waits after each run before the next one starts: an amount and its unit. */
const WaitAfterRunField: FC<WaitAfterRunFieldProps> = ({ error, minutes, onChange }) => {
    const { t } = useLingui();
    const baseId = useId();
    // What is typed, not what it works out to: 90 minutes must not turn into another unit under the cursor.
    const [typed, setTyped] = useState(() => {
        const { amount, unit } = waitParts(minutes);

        return { amount: String(amount), unit };
    });
    const units: Record<WaitUnit, string> = { days: t`days`, hours: t`hours`, minutes: t`minutes` };
    const items = WAIT_UNITS.map((unit) => {
        return { label: units[unit], value: unit };
    });
    const change = (next: { amount: string; unit: WaitUnit }) => {
        setTyped(next);
        onChange(next.amount.trim() === "" ? NaN : waitMinutes(Number(next.amount), next.unit));
    };

    return (
        <div className="space-y-1">
            <Label htmlFor={`${baseId}-amount`}>{t`Wait after each run`}</Label>
            <div className="flex gap-2">
                <Input
                    aria-describedby={error ? `${baseId}-hint ${baseId}-error` : `${baseId}-hint`}
                    aria-invalid={error !== undefined}
                    className="w-24"
                    id={`${baseId}-amount`}
                    min={1}
                    onChange={(event) => change({ ...typed, amount: event.target.value })}
                    step={1}
                    type="number"
                    value={typed.amount}
                />
                <Select items={items} onValueChange={(value) => change({ ...typed, unit: value ?? "minutes" })} value={typed.unit}>
                    <SelectTrigger aria-label={t`Unit of the wait`}>
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {items.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                                {item.label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>
            {error && (
                <p className="text-destructive text-xs" id={`${baseId}-error`}>
                    {error}
                </p>
            )}
            <p className="text-muted-foreground text-xs" id={`${baseId}-hint`}>
                {t`The time counts from the end of a run, also of one that failed. A result that needs your review counts from your decision. The first run starts after one wait, or when you press Run.`}
            </p>
        </div>
    );
};

export default WaitAfterRunField;

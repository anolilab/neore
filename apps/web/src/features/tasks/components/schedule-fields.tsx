"use client";

import { useLingui } from "@lingui/react/macro";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { Toggle } from "@neore/ui/components/toggle";
import type { FC } from "react";
import { useId, useState } from "react";

import { formatClock, monthlyCron, parseSchedule, windowCron } from "../lib/schedule-text";

const MONTH_DAYS = Array.from({ length: 31 }, (_, index) => index + 1);
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
/** From this day on, some months do not have it. */
const FIRST_UNEVEN_DAY = 29;

interface ScheduleFieldsProps {
    cron: string;
    onChange: (cron: string) => void;
}

const HourSelect: FC<{ hour: number; label: string; minute: number; onChange: (hour: number) => void }> = ({ hour, label, minute, onChange }) => {
    const id = useId();
    const items = HOURS.map((value) => {
        return { label: formatClock(value, minute), value: String(value) };
    });

    return (
        <div className="space-y-1">
            <Label id={id}>{label}</Label>
            <Select items={items} onValueChange={(value) => onChange(Number(value))} value={String(hour)}>
                <SelectTrigger aria-labelledby={id}>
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
    );
};

/**
 * The choices of the two schedules that have some: days of the month with a time, and the hours of a window. Nothing for any other
 * expression. What the fields show is read from the expression, so it is what runs.
 */
const ScheduleFields: FC<ScheduleFieldsProps> = ({ cron, onChange }) => {
    const { i18n, t } = useLingui();
    const baseId = useId();
    const parts = parseSchedule(cron);
    // The time as it is being typed, which may be none yet; the schedule's own time shows again once the field is left.
    const [timeText, setTimeText] = useState<string | undefined>(undefined);

    if (parts?.kind === "monthly") {
        const { monthDays } = parts;
        const toggle = (day: number) => {
            const next = monthDays.includes(day) ? monthDays.filter((other) => other !== day) : [...monthDays, day];

            // A schedule with no day never runs: the last one stays until another is chosen.
            if (next.length > 0) {
                onChange(monthlyCron({ ...parts, monthDays: next }));
            }
        };

        return (
            <div className="space-y-2">
                <div aria-label={t`Days of the month`} className="grid grid-cols-7 gap-1" role="group">
                    {MONTH_DAYS.map((day) => (
                        <Toggle
                            aria-label={t`Day ${day}`}
                            className="h-8 min-w-0 px-0 text-xs tabular-nums"
                            key={day}
                            onPressedChange={() => toggle(day)}
                            pressed={monthDays.includes(day)}
                            size="sm"
                            variant="outline"
                        >
                            {i18n.number(day)}
                        </Toggle>
                    ))}
                </div>
                {monthDays.some((day) => day >= FIRST_UNEVEN_DAY) && (
                    <p className="text-muted-foreground text-xs">{t`A month that does not have a chosen day is skipped for that day.`}</p>
                )}
                <div className="space-y-1">
                    <Label htmlFor={`${baseId}-time`}>{t`Time`}</Label>
                    <Input
                        className="w-32"
                        id={`${baseId}-time`}
                        onBlur={() => setTimeText(undefined)}
                        onChange={(event) => {
                            const { value } = event.target;
                            const [hour, minute] = value.split(":").map(Number);

                            setTimeText(value);

                            // An emptied or half-typed field has no time: the last one stays.
                            if (hour !== undefined && minute !== undefined) {
                                onChange(monthlyCron({ hour, minute, monthDays }));
                            }
                        }}
                        type="time"
                        value={timeText ?? formatClock(parts.hour, parts.minute)}
                    />
                </div>
            </div>
        );
    }

    if (parts?.kind === "window") {
        return (
            <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                    <HourSelect
                        hour={parts.fromHour}
                        label={t`First run`}
                        minute={parts.minute}
                        onChange={(fromHour) => onChange(windowCron({ ...parts, fromHour }))}
                    />
                    <HourSelect
                        hour={parts.toHour}
                        label={t`Last run`}
                        minute={parts.minute}
                        onChange={(toHour) => onChange(windowCron({ ...parts, toHour }))}
                    />
                </div>
                {parts.toHour < parts.fromHour && (
                    <p className="text-muted-foreground text-xs">
                        {parts.weekdaysOnly
                            ? t`The window goes past midnight. "Weekdays" is about the day each run falls on: it runs on Monday from midnight, and stops on Friday at midnight.`
                            : t`The window goes past midnight into the next day.`}
                    </p>
                )}
                <div className="flex items-center gap-2">
                    <Switch
                        checked={parts.weekdaysOnly}
                        id={`${baseId}-weekdays`}
                        onCheckedChange={(weekdaysOnly) => onChange(windowCron({ ...parts, weekdaysOnly }))}
                    />
                    <Label htmlFor={`${baseId}-weekdays`}>{t`Weekdays only`}</Label>
                </div>
            </div>
        );
    }

    return null;
};

export default ScheduleFields;

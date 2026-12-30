"use client";

import { useLingui } from "@lingui/react/macro";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import type { FC } from "react";
import { useId } from "react";

import { formatScheduledMoment } from "@/features/chat/thread/follow-up-schedule";

import type { TimeZoneMode } from "../lib/zones";
import { isKnownTimeZone } from "../lib/zones";

interface ScheduleZoneFieldProps {
    mode: TimeZoneMode;
    /** The first run of the schedule in `zone`, by the rule of the backend that runs it; `null` when it never fires, `undefined` for one that is not a schedule (yet). */
    nextRunIn: (zone: string) => number | null | undefined;
    onChange: (next: { mode: TimeZoneMode; timezone: string }) => void;
    /** The zone a schedule that follows the person is read in now. */
    personZone: string;
    /** The fixed zone, as typed. */
    timezone: string;
}

/** Which time zone a schedule is read in: one that stays, or the person's own, which moves the schedule when it changes. */
const ScheduleZoneField: FC<ScheduleZoneFieldProps> = ({ mode, nextRunIn, onChange, personZone, timezone }) => {
    const { i18n, t } = useLingui();
    const baseId = useId();
    const isFollowing = mode === "follow";
    const zone = isFollowing ? personZone : timezone.trim();
    const isKnown = isKnownTimeZone(zone);
    const nextRun = isKnown ? nextRunIn(zone) : undefined;
    const moment = nextRun === null || nextRun === undefined ? "" : formatScheduledMoment(nextRun, i18n.locale, zone);
    const labels: Record<TimeZoneMode, string> = {
        fixed: t`A fixed time zone`,
        follow: t`My time zone, wherever I am (${personZone})`,
    };

    return (
        <div className="space-y-2">
            <Label id={`${baseId}-mode`}>{t`Time zone`}</Label>
            <Select
                items={(["fixed", "follow"] as const).map((value) => {
                    return { label: labels[value], value };
                })}
                onValueChange={(value) => onChange({ mode: value === "follow" ? "follow" : "fixed", timezone })}
                value={mode}
            >
                <SelectTrigger aria-describedby={isFollowing ? `${baseId}-hint` : undefined} aria-labelledby={`${baseId}-mode`}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="fixed">{labels.fixed}</SelectItem>
                    <SelectItem value="follow">{labels.follow}</SelectItem>
                </SelectContent>
            </Select>
            {isFollowing && (
                <p className="text-muted-foreground text-xs" id={`${baseId}-hint`}>
                    {t`The schedule keeps its time of day when your time zone changes. A run whose time has already passed there happens once, right away.`}
                </p>
            )}
            {!isFollowing && (
                <>
                    <Label className="sr-only" htmlFor={`${baseId}-zone`}>
                        {t`Name of the time zone`}
                    </Label>
                    <Input
                        aria-describedby={isKnown ? undefined : `${baseId}-error`}
                        aria-invalid={!isKnown}
                        id={`${baseId}-zone`}
                        list={`${baseId}-zones`}
                        onChange={(event) => onChange({ mode, timezone: event.target.value })}
                        placeholder="Europe/Berlin"
                        value={timezone}
                    />
                    <datalist id={`${baseId}-zones`}>
                        {Intl.supportedValuesOf("timeZone").map((name) => (
                            <option key={name} value={name}>
                                {name}
                            </option>
                        ))}
                    </datalist>
                    {!isKnown && (
                        <p className="text-destructive text-xs" id={`${baseId}-error`}>
                            {t`Use a time zone name such as Europe/Berlin or UTC.`}
                        </p>
                    )}
                </>
            )}
            <p className="text-muted-foreground text-xs" role="status">
                {nextRun === null && t`This schedule never runs.`}
                {moment !== "" && t`Next run: ${moment}`}
            </p>
        </div>
    );
};

export default ScheduleZoneField;

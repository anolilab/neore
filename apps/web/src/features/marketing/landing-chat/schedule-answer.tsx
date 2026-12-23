import { useLingui } from "@lingui/react/macro";
import { Slider } from "@neore/ui/components/slider";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import type { FC } from "react";
import { useState } from "react";

import { formatClock } from "@/features/tasks/lib/schedule-text";

import Answer from "./answer";

/** The app keeps schedules in UTC: what it shows for an hour of the visitor's day, today. */
const utcClock = (hour: number): string => {
    const at = new Date();

    at.setHours(hour, 0, 0, 0);

    return formatClock(at.getUTCHours(), at.getUTCMinutes());
};

const ScheduleAnswer: FC = () => {
    const { t } = useLingui();
    const [hour, setHour] = useState(8);
    const local = formatClock(hour, 0);
    const time = utcClock(hour);
    // The server does not know the visitor's time zone.
    const isHydrated = useIsHydrated();

    return (
        <Answer
            id="schedule"
            question={t`Can it work while I am away?`}
            reply={<p>{t`Yes. Give it a task and an hour. The agent starts a new chat then, does the work and leaves the result in your list.`}</p>}
            split
        >
            <div className="surface-flat flex flex-col gap-6 rounded-xl p-5 sm:p-6">
                <p>{t`Read the new support tickets and write a summary`}</p>
                <p aria-hidden="true" className="text-[clamp(4rem,14vw,7.25rem)] leading-none font-semibold tracking-[-0.06em] tabular-nums">
                    {local}
                </p>
                <Slider
                    className="h-11"
                    max={23}
                    min={0}
                    onValueChange={(value) => setHour(typeof value === "number" ? value : (value[0] ?? 0))}
                    thumbLabel={t`Hour of the day`}
                    value={[hour]}
                />
                <div className="text-muted-foreground flex flex-wrap justify-between gap-x-6 gap-y-1" role="status">
                    {/* Only today: a schedule in UTC moves by an hour when the clocks change. */}
                    <span>{t`${local} your time today`}</span>
                    {isHydrated && <span>{t`Every day at ${time} UTC`}</span>}
                </div>
            </div>
        </Answer>
    );
};

export default ScheduleAnswer;

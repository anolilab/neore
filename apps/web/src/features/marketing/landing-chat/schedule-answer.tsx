import { useLingui } from "@lingui/react/macro";
import { Slider } from "@neore/ui/components/slider";
import type { FC } from "react";
import { useState } from "react";

import { useScheduleLabel } from "@/features/tasks/hooks/use-schedule-label";
import { formatClock } from "@/features/tasks/lib/schedule-text";

import Answer from "./answer";

const ScheduleAnswer: FC = () => {
    const { t } = useLingui();
    const scheduleLabel = useScheduleLabel();
    const [hour, setHour] = useState(8);
    const cron = `0 ${String(hour)} * * *`;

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
                    {formatClock(hour, 0)}
                </p>
                <Slider
                    className="h-11"
                    max={23}
                    min={0}
                    onValueChange={(value) => setHour(typeof value === "number" ? value : (value[0] ?? 0))}
                    thumbLabel={t`Hour of the day`}
                    value={[hour]}
                />
                <div className="text-muted-foreground flex flex-wrap justify-between gap-x-6 gap-y-1">
                    <span role="status">{scheduleLabel(cron)}</span>
                    <code className="font-mono">{cron}</code>
                </div>
            </div>
        </Answer>
    );
};

export default ScheduleAnswer;

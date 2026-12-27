"use client";

import { Meter as MeterPrimitive } from "@base-ui/react/meter";
import { BAR_FILL, BAR_TRACK } from "@ui/components/bar";
import cn from "@ui/utils/cn";

/** A bar that measures (a share, a limit), where `Progress` is one that moves towards its end. */
const Meter = ({ className, indicatorClassName, ...props }: MeterPrimitive.Root.Props & { indicatorClassName?: string }) => (
    <MeterPrimitive.Root className={cn("block w-full", className)} data-slot="meter" {...props}>
        <MeterPrimitive.Track className={BAR_TRACK} data-slot="meter-track">
            <MeterPrimitive.Indicator className={cn(BAR_FILL, indicatorClassName)} data-slot="meter-indicator" />
        </MeterPrimitive.Track>
    </MeterPrimitive.Root>
);

export { Meter };

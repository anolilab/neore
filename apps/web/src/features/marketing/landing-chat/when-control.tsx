import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from "@neore/ui/components/responsive-dropdown-menu";
import { CaretDownIcon, LightningIcon, MoonIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";

import { formatClock } from "@/features/tasks/lib/schedule-text";

import type { When } from "./hero-schedule";
import { hourOf } from "./hero-schedule";

const CHOICES: ReadonlyArray<When> = ["night", "weekdays", "monday", "now"];

const isWhen = (value: unknown): value is When => (CHOICES as ReadonlyArray<unknown>).includes(value);

/** When the request should be done, among the composer's own controls. */
const WhenControl: FC<{ onChange: (when: When) => void; value: When }> = ({ onChange, value }) => {
    const { t } = useLingui();
    const [open, setOpen] = useState(false);
    const [night, weekdays, monday] = [formatClock(hourOf("night"), 0), formatClock(hourOf("weekdays"), 0), formatClock(hourOf("monday"), 0)];
    const labels: Record<When, string> = {
        monday: t`Every Monday at ${monday}`,
        night: t`Every night at ${night}`,
        now: t`Now`,
        weekdays: t`On weekdays at ${weekdays}`,
    };
    const Icon = value === "now" ? LightningIcon : MoonIcon;

    return (
        <DropdownMenu onOpenChange={setOpen} open={open}>
            <DropdownMenuTrigger
                render={
                    <Button aria-label={t`When: ${labels[value]}`} className="surface-well gap-1.5 font-medium" size="sm" variant="ghost">
                        <Icon aria-hidden="true" className="size-3.5" />
                        {labels[value]}
                        <CaretDownIcon aria-hidden="true" className="size-3.5 opacity-60" />
                    </Button>
                }
            />
            <DropdownMenuContent align="start" className="w-56">
                <DropdownMenuRadioGroup
                    onValueChange={(next) => {
                        if (isWhen(next)) {
                            onChange(next);
                        }
                    }}
                    value={value}
                >
                    {CHOICES.map((choice) => (
                        <DropdownMenuRadioItem
                            key={choice}
                            onClick={() => {
                                setOpen(false);
                            }}
                            value={choice}
                        >
                            {labels[choice]}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default WhenControl;

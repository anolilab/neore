"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/popover";
import { Ellipsis } from "lucide-react";
import type { FC, ReactNode } from "react";

/**
 * The composer toolbar's rarely used controls (a side question, the context meter, the response language) behind one button on a
 * phone, where the row has room for the model, the mode and the goal at touch size. They are components with their own popovers, so
 * the popover stays mounted while closed, as the header's overflow does (`MobileHeaderActions`).
 */
const ComposerPhoneOverflow: FC<{ children: ReactNode }> = ({ children }) => {
    const { t } = useLingui();

    return (
        <Popover>
            <PopoverTrigger
                aria-label={t`Composer options`}
                className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex size-11 shrink-0 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:outline-hidden"
                type="button"
            >
                <Ellipsis aria-hidden="true" className="size-5" />
            </PopoverTrigger>
            <PopoverContent
                align="end"
                aria-label={t`Composer options`}
                className="w-auto max-w-[calc(100vw-1rem)] flex-row flex-wrap items-center gap-1 p-1.5 [&_button]:min-h-11 [&_button]:min-w-11"
                keepMounted
                side="top"
            >
                {children}
            </PopoverContent>
        </Popover>
    );
};

export default ComposerPhoneOverflow;

import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";

/** The one quiet row that folds finished work away: a reply's tool calls, and a coding agent's steps. */
// eslint-disable-next-line react-refresh/only-export-components -- the row's class and its label belong together, and every fold takes both
export const FOLD_TRIGGER_CLASS =
    "text-muted-foreground hover:text-foreground focus-visible:ring-ring flex min-h-11 w-full items-center gap-2 rounded-md py-1 text-left text-sm font-medium focus-visible:ring-2 sm:min-h-0";

export const FoldLabel: FC<{ icon?: ReactNode; isOpen: boolean; label: string; labelClassName?: string; mirrorsInRtl?: boolean }> = ({
    icon,
    isOpen,
    label,
    labelClassName,
    mirrorsInRtl,
}) => {
    const Chevron = isOpen ? CaretDownIcon : CaretRightIcon;

    return (
        <>
            <Chevron aria-hidden="true" className={cn("size-4 shrink-0", mirrorsInRtl && !isOpen && "rtl:-scale-x-100")} />
            {icon}
            <span className={cn("min-w-0", labelClassName)}>{label}</span>
        </>
    );
};

import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import type { FC } from "react";

/** The one quiet row that folds a coding agent's steps away, live and on a finished reply; it looks like a cloud reply's folded tool calls. */
export const FOLD_TRIGGER_CLASS =
    "text-muted-foreground hover:text-foreground focus-visible:ring-ring flex min-h-11 w-full items-center gap-2 rounded-md py-1 text-start text-sm font-medium focus-visible:ring-2 sm:min-h-0";

export const FoldLabel: FC<{ isOpen: boolean; label: string }> = ({ isOpen, label }) => {
    const Chevron = isOpen ? CaretDownIcon : CaretRightIcon;

    return (
        <>
            <Chevron aria-hidden="true" className={cn("size-4 shrink-0", !isOpen && "rtl:-scale-x-100")} />
            <span className="min-w-0">{label}</span>
        </>
    );
};

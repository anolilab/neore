import cn from "@neore/ui/utils/cn";

/** The look of a control chip under the composer panel: the project hint's pill, so the row reads as one. */
export const CONTEXT_CHIP_CLASS = cn(
    "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-left text-xs transition-colors outline-none",
    "border-border/50 bg-surface-row text-muted-foreground hover:bg-surface-row-hover hover:text-foreground",
    "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-1 disabled:cursor-default disabled:opacity-60",
);

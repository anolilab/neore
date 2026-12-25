import type { ThreadTagColor } from "./thread-tag-logic";

/**
 * Chip classes per palette key. Written out in full (not built from the key) so
 * Tailwind's scanner sees every class.
 */
export const THREAD_TAG_CHIP_CLASSES: Record<ThreadTagColor, string> = {
    amber: "bg-amber-500/15 text-amber-800 dark:bg-amber-500/25 dark:text-amber-300",
    blue: "bg-blue-500/15 text-blue-800 dark:bg-blue-500/25 dark:text-blue-300",
    gray: "bg-zinc-500/15 text-zinc-800 dark:bg-zinc-500/25 dark:text-zinc-300",
    green: "bg-green-500/15 text-green-800 dark:bg-green-500/25 dark:text-green-300",
    orange: "bg-orange-500/15 text-orange-800 dark:bg-orange-500/25 dark:text-orange-300",
    pink: "bg-pink-500/15 text-pink-800 dark:bg-pink-500/25 dark:text-pink-300",
    red: "bg-red-500/15 text-red-800 dark:bg-red-500/25 dark:text-red-300",
    teal: "bg-teal-500/15 text-teal-800 dark:bg-teal-500/25 dark:text-teal-300",
    violet: "bg-violet-500/15 text-violet-800 dark:bg-violet-500/25 dark:text-violet-300",
};

/** Solid swatch / dot classes per palette key. */
export const THREAD_TAG_DOT_CLASSES: Record<ThreadTagColor, string> = {
    amber: "bg-amber-500",
    blue: "bg-blue-500",
    gray: "bg-zinc-500",
    green: "bg-green-500",
    orange: "bg-orange-500",
    pink: "bg-pink-500",
    red: "bg-red-500",
    teal: "bg-teal-500",
    violet: "bg-violet-500",
};

/** The colour as an icon's own, per palette key. */
export const THREAD_TAG_ICON_CLASSES: Record<ThreadTagColor, string> = {
    amber: "text-amber-600 dark:text-amber-400",
    blue: "text-blue-600 dark:text-blue-400",
    gray: "text-zinc-600 dark:text-zinc-400",
    green: "text-green-600 dark:text-green-400",
    orange: "text-orange-600 dark:text-orange-400",
    pink: "text-pink-600 dark:text-pink-400",
    red: "text-red-600 dark:text-red-400",
    teal: "text-teal-600 dark:text-teal-400",
    violet: "text-violet-600 dark:text-violet-400",
};

/** A light shade behind a whole section, per palette key: light enough that its rows read as they do without it. */
export const THREAD_TAG_TINT_CLASSES: Record<ThreadTagColor, string> = {
    amber: "bg-amber-500/3 shadow-[inset_2px_0_0_var(--color-amber-500)] dark:bg-amber-500/10",
    blue: "bg-blue-500/3 shadow-[inset_2px_0_0_var(--color-blue-500)] dark:bg-blue-500/10",
    gray: "bg-zinc-500/3 shadow-[inset_2px_0_0_var(--color-zinc-500)] dark:bg-zinc-500/10",
    green: "bg-green-500/3 shadow-[inset_2px_0_0_var(--color-green-500)] dark:bg-green-500/10",
    orange: "bg-orange-500/3 shadow-[inset_2px_0_0_var(--color-orange-500)] dark:bg-orange-500/10",
    pink: "bg-pink-500/3 shadow-[inset_2px_0_0_var(--color-pink-500)] dark:bg-pink-500/10",
    red: "bg-red-500/3 shadow-[inset_2px_0_0_var(--color-red-500)] dark:bg-red-500/10",
    teal: "bg-teal-500/3 shadow-[inset_2px_0_0_var(--color-teal-500)] dark:bg-teal-500/10",
    violet: "bg-violet-500/3 shadow-[inset_2px_0_0_var(--color-violet-500)] dark:bg-violet-500/10",
};

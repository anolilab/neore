/**
 * A page link on the icon rail, on top of the rail's `size-10` item: on a window tall enough for names (`rail-names`, `global.css`) as
 * wide as the rail's column with the name under the icon. The row stays 40px high, so names never make the rail scroll. The name is
 * always in the link's text, so it is the link's one accessible name; on a short window it is visually hidden, not removed.
 */
export const RAIL_NAV_ITEM = "flex-col gap-0.5 rail-names:w-full";

/**
 * A control on the rail that has no name under it (the toggle, New chat, the bell, settings, help, the account): smaller than a page link,
 * so its hover ground keeps 4px to the edge of the rail and to the control next to it. A finger gets the full 44px.
 */
export const RAIL_CONTROL = "size-8 rounded-lg any-pointer-coarse:size-11";

/** Every icon on the rail. */
export const RAIL_ICON = "size-4.5 shrink-0";

/** The name under a page icon: one line, at least 11px, cut with an ellipsis when it is too long (the tooltip holds the full name). */
export const RAIL_NAV_NAME = "w-full truncate px-0.5 text-center text-[11px] leading-[13px] font-medium not-rail-names:sr-only";

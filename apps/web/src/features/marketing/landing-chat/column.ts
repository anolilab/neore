/** The page's margins: a gutter on narrow windows, then a centred column of 1200px. The beam starts at this margin too. */
export const PAGE_MARGIN = "[--page-margin:max(1.25rem,calc(50%-37.5rem))] md:[--page-margin:max(2.5rem,calc(50%-37.5rem))]";

/** The page's column, and the same column with room for the beam on its left. */
export const COLUMN = "px-(--page-margin)";
export const BESIDE_BEAM = "px-(--page-margin) md:ps-[calc(var(--page-margin)+9.5rem)]";

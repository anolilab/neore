/** How far above the end the list may be and still count as at the latest message, in points. */
const END_TOLERANCE = 24;

/** Whether the list shows its last message: the viewport reaches the end of the content, within the tolerance. */
export const isScrolledToEnd = ({ contentHeight, layoutHeight, offsetY }: { contentHeight: number; layoutHeight: number; offsetY: number }): boolean =>
    offsetY + layoutHeight >= contentHeight - END_TOLERANCE;

/** The button shows while a reply streams, so the state of the reply is always on screen, and whenever the list is not at its end. */
export const shouldShowScrollToLatest = ({ isScrolledToEnd: isAtEnd, isStreaming }: { isScrolledToEnd: boolean; isStreaming: boolean }): boolean =>
    isStreaming || !isAtEnd;

/** The least height of the list, in points, that has room for the controls over it: below it they would reach the header. */
export const JUMP_CONTROLS_ROOM = 80;

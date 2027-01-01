/**
 * Takes the reader to a part of the page: scrolls it to the top and moves focus to it (its own ring shows that it has it, also after a
 * click by mouse). `scrollTo` is what is scrolled when that is not the element that takes focus.
 */
export const revealAndFocus = (target: HTMLElement | null | undefined, scrollTo: HTMLElement | null | undefined = target): void => {
    scrollTo?.scrollIntoView?.({ block: "start" });
    target?.focus({ focusVisible: true, preventScroll: true } as FocusOptions);
};

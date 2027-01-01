/** Scrolls `scrollTo` to the top and focuses `target`, with its ring shown also after a click by mouse. */
export const revealAndFocus = (target: HTMLElement | null | undefined, scrollTo: HTMLElement | null | undefined = target): void => {
    scrollTo?.scrollIntoView?.({ block: "start" });
    target?.focus({ focusVisible: true, preventScroll: true } as FocusOptions);
};

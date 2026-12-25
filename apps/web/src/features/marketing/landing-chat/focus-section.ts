/** The section itself, not the first control in it, so a screen reader starts at the question. The link's own jump does the scrolling. */
const focusSection = (id: string): void => {
    document.querySelector<HTMLElement>(`#${id}`)?.focus({ preventScroll: true });
};

export default focusSection;

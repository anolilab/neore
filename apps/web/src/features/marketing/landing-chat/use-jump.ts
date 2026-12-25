import { useCallback, useRef } from "react";

/** The section itself, not the first control in it, so a screen reader starts at the question. The link's own jump does the scrolling. */
export const focusSection = (id: string): void => {
    document.querySelector<HTMLElement>(`#${id}`)?.focus({ preventScroll: true });
};

/**
 * For a menu whose links jump down the page: closing it moves the focus to the section that was picked, so the next Tab
 * goes on from there. Closed without a pick, the focus goes back to the button. Pass `finalFocus` to the popup.
 */
const useJump = () => {
    const picked = useRef<string | null>(null);

    const jumpTo = useCallback((id: string) => {
        picked.current = id;
    }, []);

    const finalFocus = useCallback(() => {
        const id = picked.current;

        if (!id) {
            return true;
        }

        picked.current = null;
        focusSection(id);

        return false;
    }, []);

    return { finalFocus, jumpTo };
};

export default useJump;

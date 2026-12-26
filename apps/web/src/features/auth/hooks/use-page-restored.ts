import { useEffect, useEffectEvent } from "react";

/**
 * Runs `onRestored` when the browser brings the page back as it was left (Back, from the page a sign-in went to): a button that kept its busy
 * state because the page was going away would keep it for good.
 */
const usePageRestored = (onRestored: () => void): void => {
    const restored = useEffectEvent(onRestored);

    useEffect(() => {
        const handlePageShow = (event: PageTransitionEvent) => {
            if (event.persisted) {
                restored();
            }
        };

        window.addEventListener("pageshow", handlePageShow);

        return () => {
            window.removeEventListener("pageshow", handlePageShow);
        };
    }, []);
};

export default usePageRestored;

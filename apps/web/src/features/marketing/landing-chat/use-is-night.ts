import { useCallback, useState } from "react";

/** The header's height: `h-16` in `site-header.tsx`. */
const HEADER = "64px";

/** Whether the header still stands on the night of the hero. True on the server, where the page is at its top. */
const useIsNight = (): { isNight: boolean; skyRef: (sky: HTMLElement | null) => (() => void) | undefined } => {
    const [isNight, setIsNight] = useState(true);
    const skyRef = useCallback((sky: HTMLElement | null) => {
        if (!sky) {
            return undefined;
        }

        // The night ends where the sky does, on the horizon. Above the header nothing counts.
        const observer = new IntersectionObserver(([entry]) => setIsNight(entry?.isIntersecting === true || (entry?.boundingClientRect.top ?? 0) > 0), {
            rootMargin: `-${HEADER} 0px 0px 0px`,
        });

        observer.observe(sky);

        return () => observer.disconnect();
    }, []);

    return { isNight, skyRef };
};

export default useIsNight;

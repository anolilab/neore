import type { RefObject } from "react";
import { useEffect, useRef } from "react";

/**
 * Whether the component is still on screen. A dialog closed while its request ran must not call `onClose` afterwards: that would
 * close whatever has been opened since.
 */
export const useStillShown = (): RefObject<boolean> => {
    const shown = useRef(true);

    useEffect(() => {
        shown.current = true;

        return () => {
            shown.current = false;
        };
    }, []);

    return shown;
};

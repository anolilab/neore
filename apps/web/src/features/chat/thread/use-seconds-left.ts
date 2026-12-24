import { useEffect, useState } from "react";

/** Whole seconds until `deadline` (epoch ms), ticking down to zero; `undefined` without one. */
export const useSecondsLeft = (deadline: number | undefined): number | undefined => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        if (deadline === undefined) {
            return undefined;
        }

        const tick = (): void => {
            setNow(Date.now());
        };

        tick();

        const interval = setInterval(tick, 500);

        return () => {
            clearInterval(interval);
        };
    }, [deadline]);

    return deadline === undefined ? undefined : Math.max(0, Math.ceil((deadline - now) / 1000));
};

import { useEffect, useState } from "react";

/** How long a question that has just changed cannot be agreed to: a press on its way was meant for what stood there before. */
const HOLD_MS = 3000;

/** Whether `said` has just taken the place of something else. Nothing said before is no change, nor is a question that is closed (`undefined`) and asked again. */
export const useIsNews = (said: string | undefined): boolean => {
    const [read, setRead] = useState(said);
    const isNews = said !== undefined && read !== undefined && said !== read;

    if (!isNews && said !== read) {
        setRead(said);
    }

    useEffect(() => {
        if (!isNews) {
            return undefined;
        }

        const timer = setTimeout(setRead, HOLD_MS, said);

        return () => clearTimeout(timer);
    }, [isNews, said]);

    return isNews;
};

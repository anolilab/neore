import { useEffect, useState } from "react";

import type { PageOffer } from "@/page-context/page-offer";
import { readOffer } from "@/page-context/page-offer";

/**
 * Subscribe `refresh` to the tab events that can change the page on offer. `changeInfo.url` is not dependable without the
 * `tabs` permission, so an event only says "look again"; the answer is always a fresh query. Returns the unsubscribe.
 */
export const watchActiveTab = (events: Pick<typeof chrome.tabs, "onActivated" | "onUpdated">, refresh: () => void): (() => void) => {
    const onUpdated = () => refresh();

    events.onActivated.addListener(refresh);
    events.onUpdated.addListener(onUpdated);

    return () => {
        events.onActivated.removeListener(refresh);
        events.onUpdated.removeListener(onUpdated);
    };
};

/**
 * The page the active tab shows, while it is readable to us. Reads the tab's address only: the page's content is never read here
 * (`captureOffered` does that, on send). `enabled: false` stops the watching.
 */
export const usePageOffer = (enabled: boolean): PageOffer | undefined => {
    const [offer, setOffer] = useState<PageOffer>();

    useEffect(() => {
        if (!enabled) {
            return undefined;
        }

        let latest = 0;
        let cancelled = false;

        const refresh = async () => {
            latest += 1;

            const mine = latest;
            let next: PageOffer | undefined;

            try {
                next = await readOffer(chrome.tabs);
            } catch {
                next = undefined;
            }

            // An older answer that lands after a newer question shows nothing.
            if (!cancelled && mine === latest) {
                setOffer(next);
            }
        };

        const unwatch = watchActiveTab(chrome.tabs, () => {
            void refresh();
        });

        void refresh();

        return () => {
            cancelled = true;
            unwatch();
        };
    }, [enabled]);

    return enabled ? offer : undefined;
};

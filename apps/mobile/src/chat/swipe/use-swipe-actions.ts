import { getItemAsync, setItemAsync } from "expo-secure-store";
import { useEffect, useSyncExternalStore } from "react";

import { settleQuietly } from "@/offline/quietly";

import type { SwipeActions } from "./swipe-setting";
import { createSwipeSetting } from "./swipe-setting";

export const swipeSetting = createSwipeSetting({ getItem: getItemAsync, setItem: setItemAsync });

/** The swipe actions as they are now; the defaults until the stored choice was read. */
export const useSwipeActions = (): SwipeActions => {
    useEffect(() => {
        settleQuietly(swipeSetting.load());
    }, []);

    return useSyncExternalStore(swipeSetting.subscribe, swipeSetting.get);
};

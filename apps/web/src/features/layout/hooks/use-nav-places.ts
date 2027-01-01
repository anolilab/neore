import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import { useLocation } from "@tanstack/react-router";
import { useMemo } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import type { NavPage, NavPlace } from "@/features/layout/lib/nav-places";
import { isOnPage, visiblePlaces } from "@/features/layout/lib/nav-places";
import useLastPageStore from "@/features/layout/stores/last-page-store";
import { useFeatureFlagReader } from "@/lib/analytics/posthog-client";

export interface NavPlaceLink extends NavPlace {
    /** The open page, when it is one of this place's. */
    currentPage: NavPage | undefined;
    /** Where its link leads: the last chat, the page last opened in it, or its first page. */
    to: string;
}

/** The places a signed-in or guest user may see, and which of them the page belongs to. */
export const useNavPlaces = (): NavPlaceLink[] => {
    const { isAnonymous } = useIsAnonymous();
    const lastChatId = useUserSettings()?.data?.lastChatId;
    const isFlagEnabled = useFeatureFlagReader();
    const pathname = useLocation({ select: (location) => location.pathname });
    // The server does not know this browser's last pages, so the first render has the first page of each place.
    const isHydrated = useIsHydrated();
    const lastPages = useLastPageStore((state) => state.lastPages);

    return useMemo(
        () =>
            visiblePlaces({ isAnonymous, isFlagEnabled }).flatMap((place) => {
                const [first] = place.pages;

                if (!first) {
                    return [];
                }

                const last = isHydrated ? place.pages.find((page) => page.to === lastPages[place.id]) : undefined;
                const page = last ?? first;

                return [
                    {
                        ...place,
                        currentPage: place.pages.find((candidate) => isOnPage(candidate, pathname)),
                        to: page.to === "/chat" && lastChatId ? `/chat/${lastChatId}` : page.to,
                    },
                ];
            }),
        [isAnonymous, isFlagEnabled, isHydrated, lastChatId, lastPages, pathname],
    );
};

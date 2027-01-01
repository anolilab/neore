import { useEffect } from "react";

import { useNavPlaces } from "@/features/layout/hooks/use-nav-places";
import useLastPageStore from "@/features/layout/stores/last-page-store";

/** Remembers the open page for a place with tabs, so its link leads back to it. */
const useRememberPage = (): void => {
    const place = useNavPlaces().find((candidate) => candidate.currentPage);
    const setLastPage = useLastPageStore((state) => state.setLastPage);
    const id = place && place.pages.length > 1 ? place.id : undefined;
    const page = place?.currentPage?.to;

    useEffect(() => {
        if (id && page) {
            setLastPage(id, page);
        }
    }, [id, page, setLastPage]);
};

export default useRememberPage;

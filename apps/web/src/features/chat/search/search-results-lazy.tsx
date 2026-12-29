import { Skeleton } from "@neore/ui/components/skeleton";
import type { ComponentProps } from "react";
import { lazy, Suspense } from "react";

// Loaded once somebody searches: the top bar and the phone's sidebar are on every chat page's first load.
const SearchResults = lazy(() => import("./search-results"));

/** The results of a search, or their outline while the code for them loads. */
const SearchResultsLazy = (props: ComponentProps<typeof SearchResults>) => (
    <Suspense
        fallback={
            <div className="flex flex-col gap-2 px-3">
                {[0, 1, 2].map((index) => (
                    <Skeleton className="h-9 w-full" key={index} />
                ))}
            </div>
        }
    >
        <SearchResults {...props} />
    </Suspense>
);

export default SearchResultsLazy;

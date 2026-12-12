import { useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

/**
 * The memory counts Memory settings shows and Clear all is offered by. Read with memory off too, so what is stored can
 * still be cleared. Not live: the aggregate reads up to 2,000 rows, and a live subscription would run it again on every
 * write a clear makes. Read again whenever the page opens or the window regains focus, as the memory list beside it
 * is, so a count cached before memories were added elsewhere is never shown; and after each change the page makes
 * (`refetch`).
 */
export const useMemoryStats = () => {
    const crpc = useCRPC();

    return useQuery({
        ...crpc.memory.functions.getMemoryStats.queryOptions({}, { live: false }),
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
    });
};

import { useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

/**
 * The memory counts Memory settings shows and Clear all is offered by. Read with memory off too, so what is stored can
 * still be cleared. Not live: the aggregate reads up to 2,000 rows, and a live subscription would run it again on every
 * write a clear makes. The page reads it again after each change it makes (`refetch`).
 */
export const useMemoryStats = () => {
    const crpc = useCRPC();

    return useQuery(crpc.memory.functions.getMemoryStats.queryOptions({}, { live: false }));
};

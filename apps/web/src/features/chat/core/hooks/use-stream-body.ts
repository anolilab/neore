import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { skipToken, useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

/** A reply with this status still changes; any other is final. */
export const isStreamOpen = (status: string): boolean => status === "pending" || status === "streaming";

/**
 * The persisted body of a run's reply, polled: a live push would re-read every chunk on each write. The running reply and the side panel both read it
 * here, so they ask with the same arguments, the proof of an unlocked chat among them, and share one cache entry. Nothing is read without a `streamId`.
 */
const useStreamBody = ({ interval, streamId, threadId }: { interval: number; streamId: string | undefined; threadId: string | undefined }) => {
    const crpc = useCRPC();
    const unlockProof = useUnlockProof(threadId);

    return useQuery({
        ...crpc.chat.streaming.getStreamBody.queryOptions(
            streamId ? { streamId: streamId as Id<"persistentStreams">, ...(unlockProof && { unlockProof }) } : skipToken,
            { live: false },
        ),
        // A failed read (locked thread, lost access, missing stream) would fail again every time.
        refetchInterval: (query) => (query.state.status === "error" || (query.state.data && !isStreamOpen(query.state.data.status)) ? false : interval),
    });
};

export default useStreamBody;

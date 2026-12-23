/**
 * Whether a chat's latest reply was read to the screen reader as it streamed. The completion announcement then says only that it is
 * complete, instead of reading its start a second time.
 */
import { create } from "zustand";

interface StreamedReplyStore {
    readOut: Record<string, boolean>;
    setReadOut: (threadId: string, readOut: boolean) => void;
}

export const useStreamedReplyStore = create<StreamedReplyStore>()((set) => {
    return {
        readOut: {},
        setReadOut: (threadId, readOut) => {
            set((state) => (state.readOut[threadId] === readOut ? state : { readOut: { ...state.readOut, [threadId]: readOut } }));
        },
    };
});

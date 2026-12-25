import { api } from "@neore/backend/api";
import type { HostTextRules } from "@neore/backend/source-control/types";
import { useQuery } from "@tanstack/react-query";
import { createContext } from "react";

import { useAction } from "@/lib/lunora/crpc";

import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, READ, useDevelopUser } from "./use-develop";

/** How the texts below read on their host, and the pull request whose uploads they may show: without one, an upload stays text. */
interface HostText {
    address?: PullRequestAddress;
    rules: HostTextRules;
}

export const HostTextContext = createContext<HostText | null>(null);

/** Read as it is, not through `lib/env.ts`: that checks every variable of the app as soon as anything imports it. */
const BACKEND = import.meta.env.VITE_LUNORA_URL as string;

/** A ticket is used until shortly before its end, so a video that was just started plays on. */
const SPARE_MS = 10 * 60 * 1000;

/** Where the page loads an upload of a pull request: the backend, which reads it with the reader's own account on the host. */
export const useMediaUrl = (address: PullRequestAddress, commentId: string | null, url: string): { isUnavailable: boolean; src: string | undefined } => {
    const getTicket = useAction(api.source_control.conversation_functions.getMediaTicket);
    const userId = useDevelopUser();
    // One ticket opens every upload of the pull request.
    const query = useQuery({
        ...READ,
        enabled: userId !== undefined,
        queryFn: async () => await getTicket(address),
        queryKey: [DEVELOP_QUERY_ROOT, userId, "media", address],
        staleTime: ({ state }) => Math.max(0, (state.data?.expiresAt ?? 0) - SPARE_MS - state.dataUpdatedAt),
    });
    const ticket = query.data?.ticket;
    const search = new URLSearchParams({ url, ...(commentId !== null && { comment: commentId }) });

    return {
        isUnavailable: query.isError || query.data === null,
        src: ticket === undefined ? undefined : `${BACKEND}/source-control/media/${ticket}?${search.toString()}`,
    };
};

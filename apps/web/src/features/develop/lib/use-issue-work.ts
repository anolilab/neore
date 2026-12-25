import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { IssueRef } from "@neore/backend/source-control/issue-types";
import { useMutation, useQuery } from "@tanstack/react-query";

import { useAction, useCRPC } from "@/lib/lunora/crpc";

/** The person's own chats linked to the issue at `url`, newest first. Live: a chat started or linked elsewhere shows up here too. */
export const useIssueChats = (url: string) => {
    const crpc = useCRPC();

    return useQuery(crpc.source_control.issue_work.listChatsForIssue.queryOptions({ url }));
};

/**
 * Work on this issue: a chat with the issue as its first turn, or the one already open for it unless `another` is asked for. `url` is the
 * issue's page, as {@link useIssueChats} asks for its chats.
 */
export const useStartWorkOnIssue = (address: IssueRef, url: string) => {
    const start = useAction(api.source_control.issue_work.startWorkOnIssue);

    return useMutation({
        // Not paused while offline: a start that waited would open a chat, or set an agent to work, at a time nobody chose. It fails at once.
        networkMode: "always",
        // `confirmedBy` is the account that asked, which the backend holds the start to. `stillUnder` asks whether the session still holds
        // that account and grant, checked at dispatch.
        mutationFn: async ({
            stillUnder,
            ...input
        }: {
            another: boolean;
            confirmedBy: string;
            /** The agent on one of the person's computers that takes it; left out, the chat is a cloud chat. */
            runner?: { agentKey: string; deviceId: Id<"devices">; folderId: string; worktree: boolean };
            stillUnder: () => boolean;
        }) => {
            if (!stillUnder()) {
                throw new Error("The session changed since this was confirmed");
            }

            return await start({ ...address, ...input, url });
        },
    });
};

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { PendingAnswer } from "../lib/pending-answers";
import { setAnswerSender } from "../lib/pending-answers";

/**
 * Sends the answers given from the sidebar once their wait is over (`pending-answers.ts`). Mounted once, for the whole app, so a
 * wait started in the sidebar is finished wherever the person has gone since. Before it sends, it asks again for the chat's open
 * requests: a request answered in the chat meanwhile, or no longer answerable, is dropped without a word, and an answer given under
 * another account is never sent. A failed send is told to the person; the request stays open and the row waits again.
 */
export const usePendingAnswerSender = (): void => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: session } = useAuthSession();
    const userId = session?.user?.id;
    const { mutateAsync } = useMutation(crpc.chat.tool_permissions.respondToToolApproval.mutationOptions());

    useEffect(() => {
        const send = async (answer: PendingAnswer, isCurrent: () => boolean): Promise<void> => {
            if (userId === undefined || userId !== answer.userId) {
                return;
            }

            const threadId = answer.threadId as Id<"threads">;

            try {
                const open = await queryClient.fetchQuery({
                    ...crpc.chat.open_approvals.getOpenApprovals.queryOptions({ threadId }, { live: false }),
                    staleTime: 0,
                });
                const stillOpen = open.status === "ok" && open.requests.some((request) => request.approvalId === answer.approvalId && request.answerable);

                // Dropped while the read was on its way (a sign-out or an account switch): not sent.
                if (!stillOpen || !isCurrent()) {
                    return;
                }

                await mutateAsync({ approvalId: answer.approvalId, decision: answer.decision, threadId });
            } catch (error) {
                if (!isCurrent()) {
                    return;
                }

                showError(error instanceof Error ? error : t`Could not send your answer. Please try again.`);
            }
        };

        setAnswerSender(send);

        return () => {
            setAnswerSender(undefined);
        };
    }, [crpc, mutateAsync, queryClient, t, userId]);
};

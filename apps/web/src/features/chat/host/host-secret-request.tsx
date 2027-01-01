"use client";

/**
 * The secret a coding agent on the person's computer asks for, beside its permission cards (`acp/secret-requests.ts`). What is typed is saved where the card says,
 * in the person's account: the agent is given neither the value nor a word of when it was saved. It waits after the agent's turn too.
 */

import { useLingui } from "@lingui/react/macro";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ComponentProps, FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { SecretAnswers } from "../thread/secret-request-card";
import SecretRequestCard from "../thread/secret-request-card";

/** A request that ran out is no error to the server, and nothing was saved: told to the card as the one it knows. */
const refuseClosed = (outcome: "closed" | "declined" | "saved"): void => {
    if (outcome === "closed") {
        throw Object.assign(new Error("The request is closed"), { data: { code: "TOOL_REQUEST_ABANDONED" } });
    }
};

const HostSecretRequest: FC<{ agent: string; threadId: string; unlockProof: string | undefined }> = ({ agent, threadId, unlockProof }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: request } = useQuery(crpc.acp.secret_requests.getHostSecretRequest.queryOptions({ threadId: threadId as never, unlockProof }));
    // As for the assistant's card: no copy of the value may outlive the call, and none may wait for a connection (`thread/request-secret-prompt.tsx`).
    const { isPending, mutateAsync, reset } = useMutation({
        ...crpc.acp.secret_requests.answerHostSecretRequest.mutationOptions(),
        gcTime: 0,
        networkMode: "always",
        retry: 0,
    });

    if (!request) {
        return null;
    }

    const answer = async (answers: SecretAnswers | null): Promise<void> => {
        const { outcome } = await mutateAsync({ answers, id: request.id, threadId: threadId as never, unlockProof }).finally(() => {
            reset();
        });

        refuseClosed(outcome);
    };

    const statusOf: ComponentProps<typeof SecretRequestCard>["statusOf"] = ({ closed, submitted }) => {
        if (closed) {
            return t`Closed, and nothing was saved. Have the agent ask again.`;
        }

        if (submitted === "decline") {
            return t`Declined`;
        }

        return submitted === "save" ? t`Saving…` : t`${agent} asks for this. It is saved in your account and never sent to your computer.`;
    };

    // Keyed by the request: what was typed for one is never on the card of the next.
    return <SecretRequestCard input={request.asked} isBusy={isPending} isOpen isOwner key={request.id} onAnswer={answer} statusOf={statusOf} />;
};

export default HostSecretRequest;

"use client";

/**
 * The secret a coding agent on the person's computer asks for, beside its permission cards (`acp/secret-requests.ts`). What is typed is saved where the card says,
 * in the person's account: the agent is given neither the value nor a word of when it was saved. It waits after the agent's turn too.
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ComponentProps, FC } from "react";
import { useEffect, useState } from "react";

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
    const {
        data: request,
        isError,
        isFetching,
        refetch,
    } = useQuery(crpc.acp.secret_requests.getHostSecretRequest.queryOptions({ threadId: threadId as never, unlockProof }));
    // As for the assistant's card: no copy of the value may outlive the call, and none may wait for a connection (`thread/request-secret-prompt.tsx`).
    const { isPending, mutateAsync, reset } = useMutation({
        ...crpc.acp.secret_requests.answerHostSecretRequest.mutationOptions(),
        gcTime: 0,
        networkMode: "always",
        retry: 0,
    });

    // The requests, by id, that were saved or ran out here: the server says nothing when one runs out.
    const [savedId, setSavedId] = useState<string>();
    const [endedId, setEndedId] = useState<string>();
    const id = request?.id;
    const leftMs = request?.leftMs;

    useEffect(() => {
        if (id === undefined || leftMs === undefined) {
            return undefined;
        }

        const timer = setTimeout(() => setEndedId(id), leftMs);

        return () => clearTimeout(timer);
    }, [id, leftMs]);

    // The agent may have asked for something the person cannot see: said, never shown as nothing asked.
    if (request === undefined && isError) {
        return (
            <div className="surface-flat flex flex-wrap items-center gap-2 rounded-xl p-3 text-sm" role="alert">
                <p className="text-destructive">{t`Could not load what the agent asks you for.`}</p>
                <Button disabled={isFetching} onClick={() => refetch()} size="sm" type="button" variant="ghost">
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    if (!request || endedId === request.id) {
        return null;
    }

    const answer = async (answers: SecretAnswers | null): Promise<void> => {
        const { outcome } = await mutateAsync({ answers, id: request.id, threadId: threadId as never, unlockProof }).finally(() => {
            reset();
        });

        refuseClosed(outcome);

        if (outcome === "saved") {
            setSavedId(request.id);
        }
    };

    const statusOf: ComponentProps<typeof SecretRequestCard>["statusOf"] = ({ closed, submitted }) => {
        if (closed) {
            return t`Closed, and nothing was saved. Have the agent ask again.`;
        }

        if (submitted === "decline") {
            return t`Declined`;
        }

        if (submitted === "save") {
            return savedId === request.id ? t`Saved` : t`Saving…`;
        }

        return t`${agent} asks for this. What you type is saved in your account, in place of what is there, and never sent to your computer.`;
    };

    // Keyed by the request: what was typed for one is never on the card of the next.
    return <SecretRequestCard input={request.asked} isBusy={isPending} isOpen isOwner key={request.id} onAnswer={answer} statusOf={statusOf} />;
};

export default HostSecretRequest;

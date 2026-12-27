"use client";

/**
 * The branch a chat's work went to another computer on, as a chip in the chat header while it is, or may be, on the remote (whatever the feature's flag says): its
 * name, what it holds, and a button to delete it from either computer. Nothing deletes it by itself, and this is the only place the app does.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "@neore/ui/components/popover";
import { CloudArrowUpIcon } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useCRPC } from "@/lib/lunora/crpc";

import useHandoffCopy from "./handoff-copy";
import type { HandoffReason } from "./handoff-plan";
import { handoffReasonOf } from "./handoff-plan";

const HandoffBranch: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const copy = useHandoffCopy();
    const crpc = useCRPC();
    const id = threadId as Id<"threads">;
    const { data: work } = useQuery(crpc.acp.handoff.getHandoffWork.queryOptions({ threadId: id }));
    const [refusal, setRefusal] = useState<HandoffReason | undefined>();
    const [failure, setFailure] = useState<string | undefined>();
    const deletion = useMutation({
        ...crpc.acp.handoff.deleteHandoffBranch.mutationOptions(undefined, { onlineOnly: true }),
        networkMode: "always",
        onError: (error) => {
            setFailure(getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            setRefusal("reason" in result ? handoffReasonOf(result.reason) : undefined);
        },
    });

    if (!work?.onRemote) {
        return null;
    }

    const { branch, commitsAhead, deleteFrom, deleteReason, deleting, fileCount, maybe } = work;
    const isDeleting = deleting || deletion.isPending;
    const carried = copy.carried(fileCount, commitsAhead);
    const reason = refusal ?? (deleteReason === undefined ? undefined : handoffReasonOf(deleteReason));

    return (
        <Popover>
            <PopoverTrigger
                render={
                    <Button
                        aria-label={t`Saved work: ${branch}`}
                        className="text-muted-foreground h-7 max-w-48 shrink-0 gap-1 px-2 text-xs"
                        size="sm"
                        variant="ghost"
                    >
                        <CloudArrowUpIcon aria-hidden className="size-3.5 shrink-0" />
                        <span className="truncate max-sm:sr-only">{t`Saved work`}</span>
                    </Button>
                }
            />
            <PopoverContent align="start" className="w-80">
                <PopoverHeader>
                    <PopoverTitle>
                        {maybe ? t`This chat's work may be on a branch of the remote` : t`This chat's work is on a branch of the remote`}
                    </PopoverTitle>
                    <PopoverDescription>
                        {maybe
                            ? t`Saving it was cut off, and nobody can say if the branch arrived. If it did, everyone who can read the repository can read it. Delete it from the computer that saved it.`
                            : t`It holds ${carried}, saved when the chat went to another computer. Everyone who can read the repository can read it. It stays until you delete it.`}
                    </PopoverDescription>
                    <p className="text-foreground font-mono break-all">{branch}</p>
                </PopoverHeader>
                {!isDeleting && (failure !== undefined || reason !== undefined) && (
                    <p className="text-sm" role="alert">
                        {failure ?? copy.reason(reason ?? "failed")}
                    </p>
                )}
                {isDeleting ? (
                    <p className="text-muted-foreground text-sm" role="status">{t`Deleting the branch…`}</p>
                ) : (
                    <div className="flex flex-col items-start gap-2">
                        {deleteFrom.length === 0 && (
                            <p className="text-muted-foreground text-sm">
                                {maybe
                                    ? t`The computer that saved the work is not online. Open Neore on it to delete the branch.`
                                    : t`Neither of the two computers is online. Open Neore on one to delete the branch.`}
                            </p>
                        )}
                        {deleteFrom.map(({ deviceId, name }) => (
                            <Button
                                key={deviceId}
                                onClick={() => {
                                    setFailure(undefined);
                                    setRefusal(undefined);
                                    deletion.mutate({ deviceId: deviceId as Id<"devices">, threadId: id, workId: work.id as Id<"acpHandoffWork"> });
                                }}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Delete the branch from ${name}`}
                            </Button>
                        ))}
                    </div>
                )}
            </PopoverContent>
        </Popover>
    );
};

export default HandoffBranch;

import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_POOL_LIMIT, MAX_POOL_NAME_LENGTH, MAX_POOLS } from "@neore/backend/workflow/limits";
import { TrashIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@ui/components/dialog";
import { Input } from "@ui/components/input";
import type { FormEvent } from "react";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/** The limits steps share by name: how many of the steps that name one may work at once, over all runs. */
const SharedLimitsDialog = ({ onClose, pools }: { onClose: () => void; pools: ReadonlyArray<{ limit: number; name: string }> }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const setPool = useMutation(
        crpc.workflow.pools.setPool.mutationOptions({
            onError: (error) => {
                showError(error);
            },
        }),
    );
    const deletePool = useMutation(
        crpc.workflow.pools.deletePool.mutationOptions({
            onError: (error) => {
                showError(error);
            },
        }),
    );
    const [name, setName] = useState("");
    const isTaken = pools.some((pool) => pool.name === name.trim());

    const handleAdd = (event: FormEvent) => {
        event.preventDefault();

        if (name.trim() !== "" && !isTaken) {
            setPool.mutate({ limit: 1, name: name.trim() }, { onSuccess: () => setName("") });
        }
    };

    return (
        <Dialog
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
            open
        >
            <DialogContent className="max-w-md">
                <DialogHeader>
                    <DialogTitle>
                        <Trans>Shared limits</Trans>
                    </DialogTitle>
                    <DialogDescription>
                        <Trans>Steps with the same limit take turns: only so many of them work at once, over all your runs.</Trans>
                    </DialogDescription>
                </DialogHeader>
                <ul className="space-y-2">
                    {pools.map((pool) => (
                        <li className="flex items-center gap-2" key={pool.name}>
                            <span className="min-w-0 flex-1 truncate text-sm">{pool.name}</span>
                            <Input
                                aria-label={t`Steps at once for ${pool.name}`}
                                className="h-8 w-20 text-sm"
                                defaultValue={pool.limit}
                                max={MAX_POOL_LIMIT}
                                min={1}
                                onBlur={(event) => {
                                    const field = event.target;
                                    const limit = Number(field.value);

                                    if (Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_POOL_LIMIT) {
                                        if (limit !== pool.limit) {
                                            setPool.mutate({ limit, name: pool.name });
                                        }
                                    } else {
                                        field.value = String(pool.limit);
                                    }
                                }}
                                type="number"
                            />
                            <Button
                                aria-label={t`Delete ${pool.name}`}
                                className="size-8"
                                onClick={() => {
                                    deletePool.mutate({ name: pool.name });
                                }}
                                size="icon"
                                variant="ghost"
                            >
                                <TrashIcon aria-hidden="true" className="size-4" />
                            </Button>
                        </li>
                    ))}
                </ul>
                <form className="flex gap-2" onSubmit={handleAdd}>
                    <Input
                        aria-label={t`Name of a new limit`}
                        className="h-8 text-sm"
                        maxLength={MAX_POOL_NAME_LENGTH}
                        onChange={(event) => {
                            setName(event.target.value);
                        }}
                        placeholder={t`Name of a new limit`}
                        value={name}
                    />
                    <Button disabled={name.trim() === "" || isTaken || pools.length >= MAX_POOLS || setPool.isPending} size="sm" type="submit">
                        <Trans>Add</Trans>
                    </Button>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default SharedLimitsDialog;

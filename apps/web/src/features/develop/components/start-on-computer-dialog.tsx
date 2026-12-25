"use client";

import { useLingui } from "@lingui/react/macro";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@neore/ui/components/alert-dialog";
import { Checkbox } from "@neore/ui/components/checkbox";
import { useId, useState } from "react";

import type { HostOffer } from "../lib/guide";

/**
 * Asked before a coding agent starts on the person's computer to work on an issue: which agent, where, that it starts now and what it may
 * do, and that it reads what strangers wrote. It works in a git worktree of its own unless the person lets it into the folder itself.
 */
const StartOnComputerDialog = ({
    offer,
    onConfirm,
    onOpenChange,
    open,
    repository,
    requestNoun,
}: {
    offer: HostOffer;
    onConfirm: (worktree: boolean) => void;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    repository: string;
    requestNoun: string;
}) => {
    const { t } = useLingui();
    const id = useId();
    const [inFolder, setInFolder] = useState(false);
    const { agentLabel, deviceName, folderLabel } = offer;

    return (
        <AlertDialog onOpenChange={onOpenChange} open={open}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{t`Start ${agentLabel} on ${deviceName}?`}</AlertDialogTitle>
                    <AlertDialogDescription>
                        {t`It starts now, from the folder ${folderLabel}. It is asked to change the code, run the tests, push a branch and open a ${requestNoun}.`}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <ul className="text-muted-foreground list-disc space-y-1 ps-4 text-sm">
                    <li>{t`It reads the issue and its comments. Other people wrote them, and they may try to mislead it.`}</li>
                    <li>{t`What it has to ask you for waits on ${deviceName}, as in any chat with it.`}</li>
                    <li>{t`Neore knows the folder only by its name. The agent is told to check first that it is a checkout of ${repository}.`}</li>
                </ul>
                <div className="flex items-start gap-2 text-sm">
                    <Checkbox checked={inFolder} className="mt-0.5" id={id} onCheckedChange={setInFolder} />
                    <label htmlFor={id}>
                        {t`Work in the folder itself, with the changes that are in it now. Otherwise the agent gets a copy of its own (a git worktree).`}
                    </label>
                </div>
                <AlertDialogFooter>
                    <AlertDialogCancel>{t`Cancel`}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => onConfirm(!inFolder)}>{t`Start the agent`}</AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
};

export default StartOnComputerDialog;

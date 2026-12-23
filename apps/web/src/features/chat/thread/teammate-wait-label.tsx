"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import { useSecondsLeft } from "@/features/chat/thread/use-seconds-left";

/** A proposed message's veto window as its sender's chip shows it. */
export interface OwnerWait {
    /** When the running window ends (epoch ms); absent while the owner is not looking. */
    deadline?: number;
    windowMs: number;
}

/** What leads the chip of a proposed message: that it waits for the owner, and for how long once they have it in view. */
const TeammateWaitLabel: FC<{ wait: OwnerWait | undefined }> = ({ wait }) => {
    const { t } = useLingui();
    const left = useSecondsLeft(wait?.deadline);
    const seconds = left ?? (wait && Math.ceil(wait.windowMs / 1000));

    return <span className="mr-1">{seconds === undefined ? t`Waiting for the owner:` : t`Waiting for the owner (${seconds} s):`}</span>;
};

export default TeammateWaitLabel;

"use client";

import { useLingui } from "@lingui/react/macro";
import { StatusMessage } from "@neore/ui/components/status-message";
import type { FC } from "react";

import type { ComputerObstacle } from "../lib/computer-places";

/** Beside the button of a form that cannot be saved with the computer as it stands: what is missing. Describes the button by `id`. */
const ComputerObstacleNote: FC<{ id: string; obstacle: ComputerObstacle | undefined }> = ({ id, obstacle }) => {
    const { t } = useLingui();
    const texts: Record<ComputerObstacle, string> = {
        chosen_gone: t`The agent you chose is not there any more. Choose another one under “Agent, computer and folder”.`,
        chosen_refused: t`The agent you chose cannot be started without you any more. Why is said under “Agent, computer and folder”.`,
        none_free: t`No agent on your computers can be started without you yet. What is missing is said under “Agent, computer and folder”.`,
    };

    return (
        <StatusMessage className="text-muted-foreground text-xs sm:mr-auto sm:self-center" id={id}>
            {obstacle && texts[obstacle]}
        </StatusMessage>
    );
};

export default ComputerObstacleNote;

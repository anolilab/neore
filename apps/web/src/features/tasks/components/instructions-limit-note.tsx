"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import { exceedsInstructionsLimit, INSTRUCTIONS_MAX } from "../lib/task-board";

/** Says by how much the instructions are over a task's limit, with the counts. Nothing while they fit. */
const InstructionsLimitNote: FC<{ id?: string; instructions: string }> = ({ id, instructions }) => {
    const { t } = useLingui();
    // The trimmed length: what `exceedsInstructionsLimit` and the form's validation compare with the limit.
    const { length } = instructions.trim();

    if (!exceedsInstructionsLimit(instructions)) {
        return null;
    }

    return (
        <p className="text-muted-foreground text-xs" id={id}>
            {t`These instructions are ${length} characters long, longer than the ${INSTRUCTIONS_MAX} a task can hold. Shorten them to save the task.`}
        </p>
    );
};

export default InstructionsLimitNote;

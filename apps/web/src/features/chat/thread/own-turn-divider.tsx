"use client";

import { useLingui } from "@lingui/react/macro";
import type { OwnTurnPart } from "@neore/backend/agent/own-turn-shape";
import type { FC } from "react";

/** Where a coding agent on a computer began a turn itself, between two messages: nobody typed what follows. */
const OwnTurnDivider: FC<{ part: OwnTurnPart }> = ({ part: { agentLabel } }) => {
    const { t } = useLingui();
    const label = t`${agentLabel} continued on its own`;

    return (
        <div aria-label={label} className="text-muted-foreground flex items-center gap-3 py-2 text-xs" role="separator">
            <span aria-hidden="true" className="bg-border h-px flex-1" />
            <span aria-hidden="true">{label}</span>
            <span aria-hidden="true" className="bg-border h-px flex-1" />
        </div>
    );
};

export default OwnTurnDivider;

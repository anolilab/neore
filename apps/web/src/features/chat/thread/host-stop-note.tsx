"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostStop } from "@neore/backend/acp/host-stop";
import type { FC } from "react";

/** Under a coding agent's reply that is no whole answer: why, in one sentence of ours. The backend keeps the word (`acp/lib/host-stop.ts`), never the agent's text. */
const HostStopNote: FC<{ stop: HostStop }> = ({ stop }) => {
    const { t } = useLingui();
    const sentences: Record<HostStop, string> = {
        empty: t`The agent ended its turn without an answer.`,
        max_tokens: t`The agent stopped at its output limit, so its answer may be cut off.`,
        max_turn_requests: t`The agent stopped at its limit of steps for one message. Write to it to go on.`,
        refusal: t`The agent declined to go on with this message.`,
    };

    return <p className="text-muted-foreground mb-2 text-sm">{sentences[stop]}</p>;
};

export default HostStopNote;

"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostStop } from "@neore/backend/acp/host-stop";
import type { FC } from "react";

/**
 * Under a coding agent's reply that is no whole answer: why, in one sentence of ours. The backend keeps the word (`acp/lib/host-stop.ts`), never the
 * agent's text. `error` is what the reply saved, shown for a word this page is too old to know.
 */
const HostStopNote: FC<{ error?: string; stop: HostStop }> = ({ error, stop }) => {
    const { t } = useLingui();
    const sentences: Partial<Record<string, string>> = {
        empty: t`The agent ended its turn without an answer.`,
        lost: t`The agent's answer did not arrive: its computer could not reach Neore for too long.`,
        max_tokens: t`The agent stopped at its output limit, so its answer may be cut off.`,
        max_turn_requests: t`The agent stopped at its limit of steps for one message. Write to it to go on.`,
        refusal: t`The agent declined to go on with this message.`,
    } satisfies Record<HostStop, string>;
    const sentence = sentences[stop] ?? error;

    return sentence === undefined ? null : <p className="text-muted-foreground mb-2 text-sm">{sentence}</p>;
};

export default HostStopNote;

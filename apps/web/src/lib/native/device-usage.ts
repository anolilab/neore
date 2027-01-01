/**
 * What the coding agents of this computer use, now or in the past week (`apps/desktop/src/device/usage/view.ts`, capability `usage`). The
 * answer comes from the shell and stays in this page. Apart from `bridge.ts` so it stays off the first load.
 */
import type { Period, StopOutcome, StopRequest, UsageReader } from "@neore/client-runtime/device-usage";
import { stopOutcomeSchema, usageNowSchema, usagePastSchema } from "@neore/client-runtime/device-usage";

import { getNative } from "./bridge";

const ask = async (view: Period | "now"): Promise<unknown> => {
    const read = getNative()?.hostLocal?.usage;

    if (read === undefined) {
        throw new Error("this app cannot tell what the coding agents use");
    }

    return await read(view);
};

const stop = async (request: StopRequest): Promise<StopOutcome> => {
    const native = getNative()?.hostLocal?.usageStop;

    if (native === undefined) {
        throw new Error("this app cannot stop what the coding agents run");
    }

    return stopOutcomeSchema.parse(await native(request));
};

export const thisComputer: UsageReader = {
    readNow: async () => usageNowSchema.parse(await ask("now")),
    readPast: async (period) => usagePastSchema.parse(await ask(period)),
    stop,
};

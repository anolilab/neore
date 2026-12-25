import { fileURLToPath } from "node:url";

import type { SpawnPlan } from "../types";

/** The scripted agent (`fake-agent.mjs`). This module imports nothing of the test framework, so the eval can use it outside a test. */
const FAKE_AGENT = fileURLToPath(new URL("fake-agent.mjs", import.meta.url));

export interface FakeAgentPlanOptions {
    cwd: string;
    /** Variables for the agent, on top of `PATH` and the log. */
    env?: Record<string, string>;
    logFile: string;
    /** The names of the variables the user "set": the only values the host scrubs from what it shows. */
    secretNames?: string[];
}

/** A plan that runs the scripted agent. */
export const fakeAgentPlan = (options: FakeAgentPlanOptions): SpawnPlan => {
    return {
        args: [FAKE_AGENT],
        command: process.execPath,
        cwd: options.cwd,
        env: { FAKE_AGENT_LOG: options.logFile, PATH: process.env.PATH ?? "", ...options.env },
        firstParty: false,
        gatewayRoute: false,
        scratch: false,
        secretNames: options.secretNames ?? [],
    };
};

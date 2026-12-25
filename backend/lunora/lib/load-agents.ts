import type { AgentConfig } from "@neore/ai/providers";

let _agentsPromise: Promise<Record<string, AgentConfig>> | undefined;

/**
 * The built agent configs, loaded once per isolate. The provider SDKs come in through a dynamic `import()` so they stay
 * out of the module-analysis bundle. A failed load is forgotten, so the next call retries instead of replaying the
 * rejection until the isolate restarts.
 */
export const getAgents = (): Promise<Record<string, AgentConfig>> => {
    _agentsPromise ??= import("@neore/ai/providers")
        .then(({ buildAgents }) => buildAgents())
        .catch((error: unknown) => {
            _agentsPromise = undefined;

            throw error;
        });

    return _agentsPromise;
};

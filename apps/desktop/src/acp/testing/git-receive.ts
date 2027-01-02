import { createRequire } from "node:module";

import { TestRunner } from "vitest";

import type { Store } from "../handoff/private-git";

const load = (): Store => {
    try {
        return (createRequire(import.meta.url)("@neore/device-core-node") as { gitReceive: Store }).gitReceive;
    } catch {
        const missing = "the addon is not built here: run `pnpm --filter @neore/device-core-node run build`";

        // CI builds the addon: a missing one is a failure there.
        if (process.env.CI) {
            return async () => {
                throw new Error(missing);
            };
        }

        console.warn(`Some tests are skipped: ${missing}`);

        return async () => {
            // A fetch never rejects, so the test itself would only hear that it failed.
            TestRunner.getCurrentTest()?.context.skip();

            throw new Error(missing);
        };
    }
};

/** The core's own `gitReceive`, from the built addon: what it refuses is part of what the tests of a fetch are about. */
export const gitReceive = load();

import { createRequire } from "node:module";

import type { Store } from "../handoff/private-git";

const load = (): Store => {
    try {
        return (createRequire(import.meta.url)("@neore/device-core-node") as { gitReceive: Store }).gitReceive;
    } catch {
        return async () => {
            throw new Error("the addon is not built here: run `pnpm --filter @neore/device-core-node run build`");
        };
    }
};

/** The core's own `gitReceive`, from the built addon: what it refuses is part of what the tests of a fetch are about. */
export const gitReceive = load();

import type { LunoraClient } from "@lunora/client";

interface Wakeable {
    wakeConnections?: () => void;
}

/**
 * Has the live client reopen a socket that is waiting out its reconnect delay. The client does this itself on a browser's
 * `online` and `visibilitychange`, and there is no `document` in React Native, so the app calls it on a return to the front
 * and on a network change. The method is not in the client's public types (upstream: `docs/agents/lunora-upstream.md`);
 * `wake-client.test.ts` fails if an update of the client drops it.
 */
export const wakeConnections = (client: LunoraClient): void => {
    (client as unknown as Wakeable).wakeConnections?.();
};

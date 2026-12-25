/** A message into a coding-agent thread from the browser: `postHostMessage` with this app's session token and backend address. */
import type { DraftFrom } from "@neore/backend/not-typed-text";
import type { HostSendInput, HostSendResult } from "@neore/client-runtime";
import { postHostMessage } from "@neore/client-runtime";

import getSessionToken from "@/lib/auth/server-functions";
import env from "@/lib/env";

export const sendHostMessage = async (input: HostSendInput & { draftFrom?: DraftFrom }, options: { fetch?: typeof fetch } = {}): Promise<HostSendResult> =>
    await postHostMessage(input, {
        backendUrl: env.VITE_LUNORA_URL,
        // Called through a wrapper: `fetch` as a bare method of the options object is an illegal invocation in browsers.
        fetch: async (url, init) => await (options.fetch ?? fetch)(url, init),
        token: getSessionToken,
    });

import { createServerEntry, createStartHandler, defaultStreamHandler } from "@tanstack/react-start/server";

import { withBearerRedirectReferrerPolicy } from "./middleware/bearer-redirect";

const handler = createStartHandler(defaultStreamHandler);

/**
 * The same entry Start generates, plus one wrapper: the redirect Start sends for a protocol-relative address returns before the
 * request middleware runs (`middleware/bearer-redirect.ts` says why it needs the header anyway).
 */
export default createServerEntry({
    fetch: async (request, options) => withBearerRedirectReferrerPolicy(request, await handler(request, options)),
});

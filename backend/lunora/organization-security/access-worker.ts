/** The access reader for an HTTP action, which has neither a `ctx.db` nor the Worker's `env` argument. */
import { env } from "cloudflare:workers";

import type { AccessVerdict } from "./access-reader";
import { accessReaderFor } from "./access-reader";

type AccessDatabase = Parameters<typeof accessReaderFor>[0];

/** How a session (an app's grant included) stands with the organizations of its person. */
export const sessionAccess = async (sessionId: string, userId: string): Promise<AccessVerdict> =>
    await accessReaderFor((env as unknown as { DB: AccessDatabase }).DB)({ kind: "session", sessionId, userId });

/** How a credential nobody signs in with again (a paired computer's secret) stands: by the account behind it. */
export const credentialAccess = async (userId: string): Promise<AccessVerdict> =>
    await accessReaderFor((env as unknown as { DB: AccessDatabase }).DB)({ kind: "credential", userId });

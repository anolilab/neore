/** The access reader (and the audit log's sink) for an HTTP action, which has neither a `ctx.db` nor the Worker's `env` argument. */
import { env } from "cloudflare:workers";

import type { AuditSink } from "../auth/organization-audit";
import { createAuditSink } from "../auth/organization-audit";
import type { AccessVerdict } from "./access-reader";
import { accessReaderFor } from "./access-reader";

type AccessDatabase = Parameters<typeof accessReaderFor>[0];

/** How a session (an app's grant included) stands with the organizations of its person, used from `address` (`addressOfRequest`). */
export const sessionAccess = async (sessionId: string, userId: string, address: string | null): Promise<AccessVerdict> =>
    await accessReaderFor((env as unknown as { DB: AccessDatabase }).DB)({ address, kind: "session", sessionId, userId });

/** Tells the audit logs of the person's organizations of something that happened outside better-auth's own routes. Never throws. */
export const auditAccountEvent: AuditSink = async (event) => {
    await createAuditSink((env as unknown as { DB: AccessDatabase }).DB)(event);
};

/**
 * How a credential nobody signs in with again (a paired computer's secret) stands: by the account behind it. `address` as {@link sessionAccess},
 * or `undefined` for a message a platform hands on, which comes from the platform's servers.
 */
export const credentialAccess = async (userId: string, address: string | null | undefined): Promise<AccessVerdict> =>
    await accessReaderFor((env as unknown as { DB: AccessDatabase }).DB)({ address, kind: "credential", userId });

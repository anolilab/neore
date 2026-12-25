import type { Doc } from "../../_generated/dataModel";
import { type DeviceTaintSource, mergeTaint } from "../../devices/lib/taint";
import { TAINT_VERSION } from "../../devices/lib/taint-version";

/** What of a session says which untrusted content it holds. */
export type SessionTaint = Pick<Doc<"acpSessions">, "handoffSentAt" | "taintedBy" | "taintVersion">;

/**
 * The untrusted content an agent's session holds. A session from before `TAINT_VERSION` that was handed another chat's turns counts as
 * having read a page: its record could not name one yet, and what it was handed is not looked at again.
 */
export const taintOfSession = (session: SessionTaint, takesHandoff = false): DeviceTaintSource[] =>
    mergeTaint(session.taintedBy, session.taintVersion !== TAINT_VERSION && (takesHandoff || session.handoffSentAt !== undefined) ? ["web"] : undefined);
